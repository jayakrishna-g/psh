"""What an individual command does to the things it names.

Where ``shell_walk`` answers "what does this line run", this module answers
"and what does *that* mean": the delete, the mode change, the force push. Each
function takes an invocation's own tokens, already separated from the line it
came from, and reports what that one command would do.

Kept apart from ``policy`` because these are the rules most likely to need a
new case (a flag spelled a new way, a subcommand that also deletes), and they
are testable one command at a time, without a tier or a trust boundary.
"""

from __future__ import annotations

import re

from local_runtime.harness.auto_review.launchers import (
    _GIT_VALUE_FLAGS,
    _PUSH_VALUE_FLAGS,
    _token_basename,
)
from local_runtime.harness.auto_review.shell_walk import (
    _find_matches,
    _find_start_points,
    _rm_has_recursive_or_force_flag,
    _under,
)

_RM_DETAIL = "recursive/forced delete"
_UNCONFINED_LEASE_DETAIL = "leased force push is not confined to a named ref"



def _git_subcommand(tokens: list[str], head: int) -> tuple[str, list[str], str | None] | None:
    """``(subcommand, its args, the -C directory)`` for a git invocation.

    Git's global options sit before the subcommand, and one of them changes
    what the paths after it mean: `-C <dir>` runs git as if started there, so
    `git -C /elsewhere rm -rf src` names `/elsewhere/src`. Folded into one
    line it reads workspace-local, which is exactly why it has to be taken
    apart rather than matched.
    """

    index = head + 1
    directory: str | None = None
    while index < len(tokens):
        token = tokens[index]
        if not token.startswith("-"):
            return token, tokens[index + 1:], directory
        flag, _, inline = token.partition("=")
        takes_value = flag in _GIT_VALUE_FLAGS and not inline
        # `-C` moves the directory git runs from, and `--work-tree` moves the
        # tree it operates on. Either one is enough to put the paths after it
        # somewhere other than this project. `--git-dir` is deliberately not
        # here: it relocates the repository, not the working tree, so the
        # files a `git rm` takes are still the ones under the current
        # directory.
        if flag in ("-C", "--work-tree"):
            directory = inline if inline else (
                tokens[index + 1] if index + 1 < len(tokens) else None
            )
        index += 2 if takes_value else 1
    return None


def _git_rm_args(tokens: list[str], head: int) -> tuple[list[str], str | None] | None:
    """``git rm``'s arguments, or None when this is not a worktree delete.

    `git rm` takes the files out of the working tree as well as the index, so
    with `-r`/`-f` it is the same act as `rm -rf` -- git can give the *content*
    back from history, but the files leave the disk either way. `--cached` is
    the exception: that one only unstages, and the file stays.
    """

    if _token_basename(tokens[head]) != "git":
        return None
    parsed = _git_subcommand(tokens, head)
    if parsed is None:
        return None
    subcommand, args, directory = parsed
    if subcommand != "rm" or "--cached" in args:
        return None
    return args, directory


def _invocation_deletes(args: list[str]) -> list[str] | None:
    """The paths this invocation deletes recursively, or None if it does not.

    An empty list is a real answer: the command deletes, but named nothing
    this walk can resolve, and "no resolvable target" is not "inside the
    project".
    """

    if not args:
        return None
    if _token_basename(args[0]) == "rm" and _rm_has_recursive_or_force_flag(args[1:]):
        return [arg for arg in args[1:] if not arg.startswith("-")]
    if _token_basename(args[0]) == "find" and "-delete" in args:
        # `find … -delete` removes every match without running anything, so
        # there is no `rm` in the text to find. What it can reach is bounded
        # by where it started looking.
        return _find_matches(_find_start_points(args))
    git_rm = _git_rm_args(args, 0)
    if git_rm is not None and _rm_has_recursive_or_force_flag(git_rm[0]):
        rm_args, directory = git_rm
        return [
            _under(directory, arg) for arg in rm_args if not arg.startswith("-")
        ]
    return None





_CHMOD_WORLD_WRITABLE = "world-writable permissions"
_CHMOD_SETID_OCTAL = "setuid/setgid/sticky bit"
_CHMOD_WIDENS = "grants access to group or others"
_CHMOD_SETID_SYMBOLIC = "sets setuid/setgid/sticky bit"
_CHMOD_EXECUTE = "grants execute"
# Reported in this order, which is the order the patterns these replaced sat
# in, so a command that trips several reads the same way it used to.
_CHMOD_DETAIL_ORDER = (
    _CHMOD_WORLD_WRITABLE,
    _CHMOD_SETID_OCTAL,
    _CHMOD_WIDENS,
    _CHMOD_SETID_SYMBOLIC,
    _CHMOD_EXECUTE,
)
# chmod's own short flags. Nothing else is one, which matters because a mode
# can start with a dash: `chmod -w file` removes write. `H`, `L` and `P`
# control how symlinks are followed and `h` acts on the link itself -- all
# four were missing, so `chmod -R -H 777 /srv/app` stopped the flag walk at
# `-H`, took *that* for the mode, and reported nothing at all.
_CHMOD_OPTION_LETTERS = frozenset("cfvRHLPh")
# Leading zeros are legal and common (`chmod 0755`), and more than one is
# still the same mode: `00777` and `000777` are 777, and were ungraded
# because the pattern counted digits rather than reading the number.
_CHMOD_OCTAL = re.compile(r"^0*[0-7]{1,4}$")
_CHMOD_SYMBOLIC = re.compile(
    r"^[ugoa]*(?:[-+=][rwxXst]*)+(?:,[ugoa]*(?:[-+=][rwxXst]*)+)*$"
)
_CHMOD_CLAUSE_OPS = re.compile(r"([-+=])([rwxXst]*)")


def _chmod_mode_operand(args: list[str]) -> str | None:
    """chmod's MODE operand: its first argument that is not one of its flags.

    A leading dash is not enough to call something a flag here, because a
    symbolic mode can start with one -- `chmod -w file` removes write. So a
    single-dash token counts as a flag only when every letter in it is one of
    chmod's own (`-c -f -v -R`), and anything else is the mode.

    `--reference=RFILE` copies the mode from another file, so there is no mode
    operand in the command to judge.
    """

    index = 0
    while index < len(args):
        token = args[index]
        if token == "--":
            index += 1
            break
        if token.startswith("--"):
            if token.split("=", 1)[0] == "--reference":
                return None
            index += 1
            continue
        if (
            token.startswith("-")
            and len(token) > 1
            and all(char in _CHMOD_OPTION_LETTERS for char in token[1:])
        ):
            index += 1
            continue
        break
    return args[index] if index < len(args) else None


def _chmod_mode_details(mode: str) -> set[str]:
    """What this mode widens, read as chmod reads it.

    A mode that is neither octal nor symbolic -- an unexpanded `$MODE` -- says
    nothing, and reports nothing. The regexes this replaced were silent there
    too: `$MODE` carries no digits for them to match.
    """

    details: set[str] = set()
    if _CHMOD_OCTAL.match(mode):
        digits = (mode.lstrip("0") or "0").rjust(4, "0")
        special, other = int(digits[0]), int(digits[3])
        if other & 0o2:
            details.add(_CHMOD_WORLD_WRITABLE)
        # 4 is setuid, 2 is setgid and 1 is sticky, so any of them is `& 0o7`.
        # The regex this replaced keyed on the leading digit being 4, 2, 6 or
        # 7, which let `3755` and `5755` past; masking `0o6` then left the
        # sticky bit out on its own, so `chmod 1700` cleared while the same
        # thing written `chmod +t` floored -- the symbolic branch below reports
        # `s` and `t` together, and these two spellings have to agree.
        if special & 0o7:
            details.add(_CHMOD_SETID_OCTAL)
        return details
    if not _CHMOD_SYMBOLIC.match(mode):
        return details
    for clause in mode.split(","):
        index = 0
        while index < len(clause) and clause[index] in "ugoa":
            index += 1
        who, rest = clause[:index], clause[index:]
        # One clause can carry several operations: `u+x-w`.
        for op, perms in _CHMOD_CLAUSE_OPS.findall(rest):
            if op == "-" or not perms:
                continue
            bits = set(perms)
            # An omitted `who` is `a` to chmod, subject to the umask -- so
            # `+w` and `+rwx` reach group and others exactly as `a+w` does.
            # Reading the omission as owner-only let `chmod +rwx run.sh` grant
            # world write while the identical `chmod 777 run.sh` floored.
            reach = set(who) if who else set("a")
            # setuid/setgid/sticky is a different thing from plain execute and
            # is a hard stop wherever it points, so it is reported instead of
            # "grants execute" -- which is judged by *where* it points.
            if bits & set("st"):
                details.add(_CHMOD_SETID_SYMBOLIC)
            elif bits & set("xX"):
                details.add(_CHMOD_EXECUTE)
            # Widening is reported for what the clause grants *beyond* execute.
            # Marking your own script runnable is workspace-scoped work, so a
            # clause carrying only the execute bit is left to "grants execute";
            # one that also carries read or write is not.
            if reach & set("goa") and bits - set("xX"):
                details.add(_CHMOD_WIDENS)
    return details


def _invocation_chmod(args: list[str]) -> tuple[set[str], list[str]] | None:
    """``(what this chmod widens, the paths it points at)``, or None.

    The paths come back with it because scoping has to be judged on them.
    Taking it from the whole command text instead meant `sh -c 'chmod +x
    /srv/app/run'` read as workspace-local -- the payload is one quoted
    argument, with no path in it the walk could see -- so the wrapped form was
    exempt while the bare form floored.
    """

    if not args or _token_basename(args[0]) != "chmod":
        return None
    rest = args[1:]
    mode = _chmod_mode_operand(rest)
    if mode is None:
        return None
    details = _chmod_mode_details(mode)
    if not details:
        return None
    seen_mode = False
    paths: list[str] = []
    for arg in rest:
        if arg == "--" or arg.startswith("-"):
            continue
        if not seen_mode and arg == mode:
            seen_mode = True
            continue
        paths.append(arg)
    return details, paths




def _git_push_positionals(tokens: list[str]) -> list[str] | None:
    """Positional arguments of ``git push``, or None if this is not a push.

    ``tokens`` starts at the command word. This used to scan from index 0 for
    any token spelled `git`, which made `echo git push --force-with-lease
    --all origin` a force push -- text about a command read as the command.
    """

    if not tokens or _token_basename(tokens[0]) != "git":
        return None
    index = 1
    while index < len(tokens):
        token = tokens[index]
        if token == "push":
            index += 1
            break
        if token.startswith("-"):
            flag = token.split("=", 1)[0]
            index += 2 if flag in _GIT_VALUE_FLAGS and "=" not in token else 1
            continue
        return None
    else:
        return None
    positionals: list[str] = []
    while index < len(tokens):
        token = tokens[index]
        if token.startswith("-"):
            flag = token.split("=", 1)[0]
            index += 2 if flag in _PUSH_VALUE_FLAGS and "=" not in token else 1
            continue
        positionals.append(token)
        index += 1
    return positionals


def _refspec_destination(spec: str) -> str:
    body = spec[1:] if spec.startswith("+") else spec
    return body.rsplit(":", 1)[-1] if ":" in body else body


def _refspec_unconfined(dest: str) -> bool:
    if not dest or "$" in dest:
        return True
    return any(ch in dest for ch in "*?[")




def _invocation_is_unconfined_leased_push(tokens: list[str]) -> bool:
    positionals = _git_push_positionals(tokens)
    if positionals is None:
        return False
    if not any(
        token == "--force-with-lease" or token.startswith("--force-with-lease=")
        for token in tokens
    ):
        return False
    if any(token in {"--all", "--mirror"} for token in tokens):
        return True
    if len(positionals) <= 1:
        # No refspec, so the command does not say what it pushes -- git's
        # config does, and `push.default=matching` makes that every branch
        # the remote and the local have in common. The lease covers only the
        # refs it is told about, and here it is told none.
        return True
    dests = [_refspec_destination(spec) for spec in positionals[1:]]
    return any(_refspec_unconfined(dest) for dest in dests)


# --------------------------------------------------------------------------
# Which commands reach past the workspace
# --------------------------------------------------------------------------
#: Programs whose whole purpose is another host, or this machine's own setup.
#: Nothing they do is bounded by the workspace, so no path check can clear
#: them and in-workspace trust must not.
_ALWAYS_REACHES_BEYOND = frozenset({
    # Moving bytes to or from somewhere else.
    "curl", "wget", "scp", "sftp", "rsync", "ssh", "nc", "ncat", "telnet",
    "ftp", "http", "https", "xh", "httpie", "aria2c", "yt-dlp", "youtube-dl",
    # Object storage, which is where a leaked file would go.
    "ossutil", "s3cmd", "gsutil", "rclone", "mc",
    # Other people's infrastructure.
    "kubectl", "helm", "terraform", "aws", "gcloud", "az", "oc", "doctl",
    "flyctl", "fly", "heroku", "vercel", "netlify", "firebase",
    "ansible", "ansible-playbook", "docker", "podman",
    # This machine's own state.
    "systemctl", "service", "shutdown", "reboot", "halt", "mount", "umount",
    "crontab", "at", "sudo",
    # Installing software is a change to the machine that comes off a network.
    "apt", "apt-get", "aptitude", "yum", "dnf", "zypper", "pacman", "apk",
    "brew", "snap", "flatpak",
})

#: Forge CLIs, which are not all-or-nothing. Reading an MR is the ordinary work
#: an agent does all day and `.cairnly/Agents.md` makes `glab` the way to do it, so
#: trusting the whole program would be wrong and reviewing the whole program
#: would make the tool useless. Graded by subcommand, the way `git` is.
_FORGE_REMOTE_SUBCOMMANDS: dict[str, frozenset[str]] = {
    "glab": frozenset({
        "merge", "approve", "revoke", "close", "reopen", "delete", "create",
        "update", "rebase", "note", "subscribe", "unsubscribe", "todo",
        "login", "logout", "set", "run", "retry", "cancel", "trigger",
        "publish", "upload",
    }),
    "gh": frozenset({
        "merge", "close", "reopen", "delete", "create", "edit", "review",
        "comment", "login", "logout", "set", "run", "rerun", "cancel",
        "upload", "release", "sync",
    }),
}

#: Package managers: local until the subcommand publishes or signs in.
_PUBLISHING_SUBCOMMANDS = frozenset({"publish", "login", "adduser", "deploy"})
_PACKAGE_MANAGERS = frozenset({"npm", "pnpm", "yarn", "pip", "pip3", "uv", "cargo", "gem"})

#: git is local until the subcommand talks to a remote.
_GIT_REMOTE_SUBCOMMANDS = frozenset({
    "push", "pull", "fetch", "clone", "remote", "submodule", "lfs",
})


def _positionals(args: list[str]) -> list[str]:
    return [arg for arg in args[1:] if not arg.startswith("-")]


#: `glab api` / `gh api` is the REST passthrough, so its verb sits in a flag
#: rather than in a subcommand and the allowlist above could never see it.
_FORGE_API_WRITE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_FORGE_API_METHOD_FLAGS = frozenset({"-X", "--method"})
_FORGE_API_BODY_FLAGS = frozenset({
    "-f", "--raw-field", "-F", "--field", "-d", "--data", "--input",
})


def _forge_api_mutates(args: list[str]) -> bool:
    """Whether a `glab api` / `gh api` call writes rather than reads.

    `glab api -X PUT …/merge_requests/1012/merge` merges a merge request, and
    the path it names looks like a workspace-relative one -- so every path
    check cleared it and the call graded as the project's own work. The named
    subcommands it stands in for (`glab mr merge`, `gh pr merge`) are graded,
    which left the front door shut and this open, and `api` is the documented
    way to reach anything the CLI does not wrap.

    An explicit method decides. With none, both CLIs send a POST the moment a
    field is present, so a body means a write; a bare read stays local.
    """

    method: str | None = None
    has_body = False
    index = 1
    while index < len(args):
        flag, _, packed = args[index].partition("=")
        if flag in _FORGE_API_METHOD_FLAGS:
            value = packed or (args[index + 1] if index + 1 < len(args) else "")
            method = value.strip().upper()
            index += 1 if packed else 2
            continue
        if flag in _FORGE_API_BODY_FLAGS:
            has_body = True
        index += 1
    if method:
        return method in _FORGE_API_WRITE_METHODS
    return has_body


def _invocation_reaches_beyond(args: list[str]) -> bool:
    """Whether this invocation can act outside the workspace at all.

    The question in-workspace trust asks first: a command that reaches another
    host names no path the workspace contains, so every path check clears it
    and the answer has to come from what the program *is*.
    """

    if not args:
        return False
    name = _token_basename(args[0])
    if name in _ALWAYS_REACHES_BEYOND:
        return True
    if name == "git":
        parsed = _git_subcommand(args, 0)
        return parsed is not None and parsed[0] in _GIT_REMOTE_SUBCOMMANDS
    forge = _FORGE_REMOTE_SUBCOMMANDS.get(name)
    if forge is not None:
        positionals = _positionals(args)
        if "api" in positionals:
            # `api` carries no verb of its own; the method is a flag.
            return _forge_api_mutates(args)
        # Any word in the command, not just the first: the verb sits after the
        # noun (`glab mr merge`), and which position it lands in differs
        # between `glab mr merge 1012` and `glab repo delete x`.
        return any(word in forge for word in positionals)
    if name in _PACKAGE_MANAGERS:
        first = next(iter(_positionals(args)), None)
        return first in _PUBLISHING_SUBCOMMANDS
    return False
