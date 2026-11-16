"""What a command's head word is, once the launchers in front of it are stepped over.

`sudo npm test` runs `npm`; `env FOO=1 timeout 30 rm -rf build` runs `rm`. The
tables here say which words are launchers, which of their flags take a value,
and which spend a positional of their own -- and that is a different kind of
knowledge from how a shell line decomposes into stages, which is what
``shell_walk`` does with the answer.

Split out of ``shell_walk`` when it outgrew the file-length limit. The
dependency runs one way: this module knows nothing about chains, pipes or
redirects, so ``shell_walk`` imports it and not the other way round.
"""

from __future__ import annotations

import re
from collections.abc import Iterable

# Prefixes that still run their operand. Each value-flag consumes the next
# token (`sudo -u root rm` is `rm`, not `-u`). `timeout`'s first positional
# is a duration, not the command.
_WRAPPER_VALUE_FLAGS: dict[str, frozenset[str]] = {
    "sudo": frozenset({
        "-u", "--user", "-g", "--group", "-h", "--host",
        "-p", "--prompt", "-C", "--close-from", "-D", "--chdir",
        "-R", "--chroot", "-T", "--command-timeout", "--role", "--type",
    }),
    "env": frozenset({"-u", "--unset", "-C", "--chdir", "-S", "--split-string"}),
    "nice": frozenset({"-n", "--adjustment"}),
    "timeout": frozenset({"-k", "--kill-after", "-s", "--signal"}),
    "xargs": frozenset({
        "-n", "-P", "-s", "-L", "-I", "-E", "-e", "-a", "-d",
        "--max-args", "--max-procs", "--max-chars", "--max-lines",
        "--replace", "--eof", "--arg-file", "--delimiter",
    }),
    "command": frozenset(),
    "time": frozenset({"-o", "-f", "--output", "--format"}),
    "nohup": frozenset(),
    "exec": frozenset({"-a"}),
    # Launchers that sit in front of the real binary the same way `sudo` does.
    # This is an allowlist, and that is a deliberate choice with a known cost:
    # a wrapper not named here hides the command behind it, because the walk
    # stops at the first word it does not know to step over. The alternative --
    # stepping over any unrecognised word in head position -- would read
    # `echo rm -rf /etc` as a delete, which is the review noise this walk
    # exists to remove. So the table is extended when a gap is found, and a
    # gap is a missing entry rather than a wrong rule.
    "doas": frozenset({"-u", "-C"}),
    "setsid": frozenset(),
    "stdbuf": frozenset({"-i", "-o", "-e", "--input", "--output", "--error"}),
    "ionice": frozenset({"-c", "-n", "-p", "--class", "--classdata", "--pid"}),
    "chroot": frozenset({"--userspec", "--groups"}),
    "unbuffer": frozenset(),
    "eatmydata": frozenset(),
    "proot": frozenset({"-r", "-b", "-w", "-R"}),
    # `flock lockfile cmd` and `chroot newroot cmd` spend their first
    # positional on something that is not the command, the way `timeout` spends
    # its first on a duration; `busybox cmd` spends nothing, the applet name
    # *is* the command. Without these, `flock /tmp/l rm -rf /etc` graded
    # `/tmp/l` and reported nothing.
    "flock": frozenset({"-w", "--wait", "--timeout", "-E", "--conflict-exit-code"}),
    "busybox": frozenset(),
    # `taskset <mask> cmd` spends its first positional on a CPU mask unless
    # `-c` names the list instead; the rest run the command straight after
    # their own flags. Each was found by walking the table against a delete:
    # `taskset 1 rm -rf /etc` and `strace rm -rf /etc` reported nothing.
    "taskset": frozenset({"-c", "--cpu-list", "-p", "--pid"}),
    "strace": frozenset({"-o", "-e", "-p", "-s", "-E", "-P", "--output"}),
    "ltrace": frozenset({"-o", "-e", "-p", "--output"}),
    "proxychains": frozenset({"-f"}),
    "proxychains4": frozenset({"-f"}),
    "watch": frozenset({"-n", "--interval", "-d", "--differences"}),
    "parallel": frozenset({"-j", "--jobs", "-n", "-N", "--delimiter", "-d"}),
    "retry": frozenset({"-t", "--times", "-d", "--delay"}),
}
_WRAPPER_NAMES = frozenset(_WRAPPER_VALUE_FLAGS)
# Wrappers whose first positional argument is an operand of their own -- a
# duration, a lock file, a new root -- and never the command being run.
_OPERAND_WRAPPERS = frozenset({"timeout", "flock", "chroot", "taskset"})
# ...unless a flag already named the thing that positional would have named.
# `taskset 1 rm -rf /etc` spends a word on the mask; `taskset -c 0 rm -rf /etc`
# spends it on the flag instead, and stepping over one anyway consumed `rm` and
# left `-rf /etc` as the command.
_OPERAND_SUPPRESSING_FLAGS: dict[str, frozenset[str]] = {
    "taskset": frozenset({"-c", "--cpu-list"}),
}
_SHELL_NAMES = frozenset({"sh", "bash", "zsh", "ksh", "dash"})
# Shell options that take a value of their own, which is not the payload.
_SHELL_VALUE_FLAGS = frozenset({"-o", "+o", "--rcfile", "--init-file"})
# Words that sit in front of a command in a `;`-split part (`then rm -rf /`).
_SHELL_PREFIX_WORDS = frozenset({
    "then", "do", "else", "elif", "if", "while", "until", "!", "{",
})
_ASSIGNMENT_TOKEN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_GIT_VALUE_FLAGS = frozenset({
    "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env",
})
_PUSH_VALUE_FLAGS = frozenset({
    "-o", "--push-option", "--repo", "--receive-pack", "--exec",
})


#: Wrapper flags whose value is the directory the command then runs in. The
#: walk read `cwd` from `cd` alone, so `env -C /srv rm -rf x` deletes `/srv/x`
#: while the trust check placed `x` against the workspace and cleared it.
_DIRECTORY_FLAGS: dict[str, frozenset[str]] = {
    "env": frozenset({"-C", "--chdir"}),
    "sudo": frozenset({"-D", "--chdir"}),
    "proot": frozenset({"-w", "--pwd", "-r", "--rootfs"}),
}
#: Wrappers whose first positional is that directory rather than a flag value.
#: `chroot /mnt rm -rf x` deletes `/mnt/x`.
_DIRECTORY_OPERAND_WRAPPERS = frozenset({"chroot"})


def _token_basename(token: str) -> str:
    return token.rsplit("/", 1)[-1]


def _skip_wrapper_args(name: str, tokens: list[str], index: int) -> int:
    """Advance past flags (and their arguments) belonging to ``name``."""

    value_flags = _WRAPPER_VALUE_FLAGS.get(name, frozenset())
    suppressors = _OPERAND_SUPPRESSING_FLAGS.get(name, frozenset())
    positional_spent = False
    while index < len(tokens):
        token = tokens[index]
        if token == "--":
            return index + 1
        if name == "env" and _ASSIGNMENT_TOKEN.match(token):
            index += 1
            continue
        if token.startswith("-"):
            flag = token.split("=", 1)[0]
            # `sudo -iu root` packs two flags into one word, and only the
            # last letter can take the value. Reading `-iu` as a whole found
            # no match, moved on by one, and left `root` looking like the
            # command.
            packed_value = (
                not token.startswith("--")
                and len(token) > 2
                and "=" not in token
                and f"-{token[-1]}" in value_flags
            )
            if suppressors and (
                flag in suppressors
                or (
                    not token.startswith("--")
                    and any(f"-{ch}" in suppressors for ch in token[1:])
                )
            ):
                positional_spent = True
            if (flag in value_flags and "=" not in token) or packed_value:
                index += 2
            else:
                index += 1
            continue
        if name in _OPERAND_WRAPPERS and not positional_spent:
            return index + 1
        return index
    return index


def wrapper_directory(tokens: list[str], head: int) -> str | None:
    """The directory a wrapper puts its command in, if it names one.

    Read from the wrapper prefix -- the tokens the walk steps over to find the
    command -- so it applies to that one invocation. A `cd` changes the
    directory for everything after it in the chain; `env -C /srv rm -rf x`
    changes it for `rm` and nothing else.
    """

    index = 0
    while index < head:
        name = _token_basename(tokens[index])
        flags = _DIRECTORY_FLAGS.get(name)
        if flags is not None:
            scan = index + 1
            while scan < head:
                flag, _, packed = tokens[scan].partition("=")
                if flag in flags:
                    if packed:
                        return packed
                    return tokens[scan + 1] if scan + 1 < head else None
                scan += 1
        if name in _DIRECTORY_OPERAND_WRAPPERS:
            operand = next(
                (t for t in tokens[index + 1 : head] if not t.startswith("-")), None
            )
            if operand is not None:
                return operand
        index += 1
    return None


def _command_head(tokens: list[str]) -> int | None:
    """Index of the command word after assignments, wrappers and their flags."""

    index = 0
    while index < len(tokens):
        token = tokens[index]
        if _ASSIGNMENT_TOKEN.match(token) or token in _SHELL_PREFIX_WORDS:
            index += 1
            continue
        name = _token_basename(token)
        if name in _WRAPPER_NAMES:
            index = _skip_wrapper_args(name, tokens, index + 1)
            continue
        return index
    return None



def _shell_c_script(tokens: list[str], head: int) -> str | None:
    """The operand of ``sh -c`` / ``bash -lc`` / ``--command``, if any."""

    if _token_basename(tokens[head]) not in _SHELL_NAMES:
        return None
    index = head + 1
    while index < len(tokens):
        token = tokens[index]
        if token in _SHELL_VALUE_FLAGS:
            # `bash -o pipefail -c '…'`: the option's value is not a flag, so
            # without this the walk read `pipefail` as the end of the flags
            # and never reached the payload.
            index += 2
            continue
        if token in {"-c", "--command"} or token.startswith("--command="):
            if "=" in token:
                return token.split("=", 1)[1]
            return tokens[index + 1] if index + 1 < len(tokens) else None
        if token.startswith("-") and not token.startswith("--") and "c" in token:
            return tokens[index + 1] if index + 1 < len(tokens) else None
        if token.startswith("-"):
            index += 1
            continue
        return None
    return None


# How deep the walk follows nesting -- `sh -c` payloads inside command
# substitutions inside more of the same. Deep enough that no real command
# reaches it, shallow enough that a hostile one cannot exhaust the stack: the
# descent used to recurse without a bound, and ~600 nested `$(` raised
# `RecursionError`, which surfaced as a generic unreadable block instead of
# the finding the command had earned.


#: Heads whose operand is code this walk does not read. A `sh -c` script is
#: descended into (see ``_shell_c_script``); these are not. ``None`` means
#: every operand is code, which is what `eval` is.
#:
#: Keyed on the name with any version suffix removed (see `_interpreter_name`),
#: because the installed spelling carries one far more often than not:
#: `python3.11`, `perl5.36`, `ruby3.1` and `php8.2` all missed an exact-basename
#: lookup, and their `-c`/`-e`/`-r` payload then read as an in-project path.
_UNREAD_CODE_FLAGS: dict[str, frozenset[str] | None] = {
    "eval": None,
    "fish": frozenset({"-c", "--command"}),
    "csh": frozenset({"-c"}),
    "tcsh": frozenset({"-c"}),
    "python": frozenset({"-c"}),
    "node": frozenset({"-e", "--eval", "-p", "--print"}),
    "nodejs": frozenset({"-e", "--eval", "-p", "--print"}),
    "bun": frozenset({"-e", "--eval"}),
    "deno": frozenset({"eval"}),
    "perl": frozenset({"-e", "-E"}),
    "ruby": frozenset({"-e"}),
    "php": frozenset({"-r"}),
    "lua": frozenset({"-e"}),
    "rscript": frozenset({"-e"}),
    # Windows ships one of these on every host, and the desktop targets it.
    "pwsh": frozenset({"-c", "-command", "-encodedcommand"}),
    "powershell": frozenset({"-c", "-command", "-encodedcommand"}),
    # macOS: `osascript -e 'do shell script "…"'` is a shell with extra steps.
    "osascript": frozenset({"-e"}),
}

#: A trailing version, as an installed interpreter is usually named.
_VERSION_SUFFIX = re.compile(r"[\d.]+$")


def _interpreter_name(token: str) -> str:
    """The basename with any trailing version removed, lowercased.

    `python3.11` -> `python`, `perl5.36` -> `perl`, `PWSH.EXE` -> `pwsh`.
    A name that is *only* digits keeps its own spelling, so `7z` stays `7z`
    rather than becoming nothing and matching the empty-string key.
    """

    name = _token_basename(token).lower()
    if name.endswith(".exe"):
        name = name[: -len(".exe")]
    return _VERSION_SUFFIX.sub("", name) or name


#: A command word the walk cannot resolve to a program. `$SHELL`, `${SHELL}`,
#: `$0` and `` `which sh` `` are all decided at run time, so nothing is known
#: about what the flags after them mean -- and `$SHELL -c 'rm -rf /srv'` held
#: no whitespace in its head, so the unread-code check passed it through.
_RUNTIME_WORD = re.compile(r"[$`]")


def carries_unread_code(
    invocations: Iterable[tuple[list[str], str | None, list[str]]],
) -> bool:
    """Whether any of these runs code the walk never read.

    `sh -c 'rm -rf /srv'` is descended into and graded on what it runs. `eval
    'rm -rf /srv'`, `fish -c`, `python3 -c` and `node -e` are not, and the
    payload then sat in the operand list as one token -- `rm -rf /srv` holds a
    `/`, so it was placed against the workspace, found inside it, and the
    whole line came out as the project's own work.

    A head holding whitespace is the same problem one step further on: it is
    never a program name, it is a command string something else will re-parse,
    which is what `watch 'rm -rf /etc'` leaves once the walk steps over
    `watch`. Nothing is known about any of this, and nothing known must not
    read as trusted.

    Takes the walk's output rather than the text, so a caller that already has
    it does not pay for a second walk.
    """

    for args, _cwd, _writes in invocations:
        if not args:
            continue
        if any(character.isspace() for character in args[0]):
            return True
        if _RUNTIME_WORD.search(args[0]):
            # The program is chosen at run time, so the flags after it cannot
            # be read either. `$SHELL -c 'rm -rf /srv'` was trusted because the
            # head is not a shell name and holds no whitespace.
            return True
        name = _interpreter_name(args[0])
        if name not in _UNREAD_CODE_FLAGS:
            continue
        flags = _UNREAD_CODE_FLAGS[name]
        if flags is None:
            if len(args) > 1:
                return True
            continue
        if any(operand.partition("=")[0].lower() in flags for operand in args[1:]):
            return True
    return False
