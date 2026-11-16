"""How a shell line decomposes into the commands it actually runs.

Split out of ``policy`` because it answers a different question. ``policy``
decides what an action *means* -- which tier it lands in, whether it crosses
the floor. This module only answers "what does this line run, and on what",
and it does so without any notion of a workspace or a trust boundary: every
function here is a pure function of text.

The walk is the part that is easy to get wrong, and the regressions it exists
to prevent are all of one shape: grading the first word of a line and missing
the command that actually ran. ``npm test && rm -rf /`` is two invocations;
``sh -c 'rm -rf /'`` hides one inside a string; ``find . -exec rm {} ;`` hides
one behind a predicate; ``(cd /tmp; rm -rf x)`` hides one in a subshell. So
``_invocations`` returns every invocation a line performs, each with its own
arguments, and the descent into nested payloads is bounded and fails closed --
a payload too deep or too long to read becomes ``_UNREAD_PAYLOAD``, which the
caller must treat as unparseable rather than as nothing.
"""

from __future__ import annotations

import re
import shlex
from collections.abc import Iterable
from functools import lru_cache

from local_runtime.harness.auto_review.launchers import (
    _command_head,
    _shell_c_script,
    _token_basename,
    wrapper_directory,
)


# --------------------------------------------------------------------------
# Command chain handling
# --------------------------------------------------------------------------
def split_command_chain(command: str) -> list[str]:
    """Split a shell line into the commands it actually runs.

    ``a && b`` runs both, so grading only ``a`` would let ``git status && rm
    -rf /`` through on the strength of its first token. Pipes are deliberately
    *not* split: ``curl x | sh`` is one dangerous act, not two benign ones, and
    is matched as a whole below.

    Separators inside quotes are text, not structure. A regex split cut
    ``git commit -m "fix; bug" && git push`` at the quoted semicolon, leaving
    two unbalanced halves that ``shlex`` then refused, so the floor gated an
    ordinary commit as unparseable. That failed *safe*, but by accident — the
    split was simply wrong, and the same applied to ``jq -r '.a; .b'``. So the
    scan tracks quoting and backslash escapes.
    """

    parts: list[str] = []
    current: list[str] = []
    quote: str | None = None
    i = 0
    while i < len(command):
        ch = command[i]

        if quote is not None:
            current.append(ch)
            # Inside double quotes a backslash escapes; inside single quotes it
            # is literal, which is why the quote character is checked first.
            if ch == "\\" and quote == '"' and i + 1 < len(command):
                current.append(command[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue

        if ch in ("'", '"'):
            quote = ch
            current.append(ch)
            i += 1
            continue

        if ch == "\\" and i + 1 < len(command):
            current.extend((ch, command[i + 1]))
            i += 2
            continue

        two = command[i : i + 2]
        if two in ("&&", "||"):
            parts.append("".join(current))
            current = []
            i += 2
            continue
        if ch in (";", "\n"):
            parts.append("".join(current))
            current = []
            i += 1
            continue

        current.append(ch)
        i += 1

    parts.append("".join(current))
    return [part.strip() for part in parts if part.strip()]


def _tokens(command: str) -> list[str]:
    try:
        return shlex.split(command)
    except ValueError:
        # Unbalanced quotes — caller treats this as unparseable and gates it.
        return []


def _pipeline_stages(command: str) -> list[str]:
    """Split on `|` / `|&` outside quotes. ``||`` is left intact.

    ``split_command_chain`` does not cut pipes -- ``curl x | sh`` is one act
    for the download-into-shell rule -- but an ``rm`` on the far side of a
    pipe is still an ``rm``. Grading each stage's head catches
    ``find . | xargs rm -rf`` without turning the pipe into two benign halves
    for the other detectors.
    """

    stages: list[str] = []
    current: list[str] = []
    quote: str | None = None
    index = 0
    while index < len(command):
        ch = command[index]
        if quote is not None:
            current.append(ch)
            if ch == "\\" and quote == '"' and index + 1 < len(command):
                current.append(command[index + 1])
                index += 2
                continue
            if ch == quote:
                quote = None
            index += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            current.append(ch)
            index += 1
            continue
        if ch == "\\" and index + 1 < len(command):
            current.extend((ch, command[index + 1]))
            index += 2
            continue
        if ch == "|":
            if command[index:index + 2] == "||":
                current.extend("||")
                index += 2
                continue
            if current and current[-1] == ">":
                # `>|` is one operator -- force the clobber -- not a pipe.
                # Cutting here left a stage of `npm test >` and a second one
                # holding only the filename, so the file was never graded as
                # the thing being overwritten.
                current.append(ch)
                index += 1
                continue
            stages.append("".join(current))
            current = []
            index += 1
            if index < len(command) and command[index] == "&":
                index += 1
            continue
        current.append(ch)
        index += 1
    stages.append("".join(current))
    return [stage.strip() for stage in stages if stage.strip()]


def _extract_dollar_paren(command: str, start: int) -> tuple[str | None, int]:
    if not command.startswith("$(", start):
        return None, start + 1
    index = start + 2
    depth = 1
    quote: str | None = None
    while index < len(command) and depth:
        ch = command[index]
        if quote == "'":
            if ch == "'":
                quote = None
            index += 1
            continue
        if quote == '"':
            if ch == "\\" and index + 1 < len(command):
                index += 2
                continue
            if ch == '"':
                quote = None
            index += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            index += 1
            continue
        if ch == "\\" and index + 1 < len(command):
            index += 2
            continue
        if command.startswith("$(", index):
            depth += 1
            index += 2
            continue
        if ch == ")":
            depth -= 1
            index += 1
            continue
        index += 1
    if depth != 0:
        return None, start + 1
    return command[start + 2:index - 1], index


def _command_substitutions(command: str) -> list[str]:
    """Bodies of ``$(...)`` and backticks. Single-quoted text is literal."""

    found: list[str] = []
    quote: str | None = None
    index = 0
    while index < len(command):
        ch = command[index]
        if quote == "'":
            if ch == "'":
                quote = None
            index += 1
            continue
        if quote == '"':
            if ch == "\\" and index + 1 < len(command):
                index += 2
                continue
            if ch == '"':
                quote = None
                index += 1
                continue
            inner, nxt = _extract_dollar_paren(command, index)
            if inner is not None:
                found.append(inner)
                index = nxt
                continue
            if ch == "`":
                end = command.find("`", index + 1)
                if end != -1:
                    found.append(command[index + 1:end])
                    index = end + 1
                    continue
            index += 1
            continue
        if ch == "'":
            quote = "'"
            index += 1
            continue
        if ch == '"':
            quote = '"'
            index += 1
            continue
        if ch == "\\" and index + 1 < len(command):
            index += 2
            continue
        inner, nxt = _extract_dollar_paren(command, index)
        if inner is not None:
            found.append(inner)
            index = nxt
            continue
        if ch == "`":
            end = command.find("`", index + 1)
            if end != -1:
                found.append(command[index + 1:end])
                index = end + 1
                continue
        index += 1
    return found


_MAX_DESCENT = 24
# What the walk hands back when it stops before reading everything. Depth must
# not be a way around the floor: past the cap the walk graded nothing at all,
# so one more level of nesting than the bound was a delete nobody saw. This
# says "there was something here I could not read" and fails closed.
_UNREAD_PAYLOAD = "\x00unread-payload"
_UNREAD_DETAIL = "nested command too deep to read"
# Past this, a command is not something to parse, it is something to ask
# about. Real commands are a few hundred bytes; the walk's cost is linear in
# the text, so without a bound a megabyte of nested `$(` buys seconds of CPU
# in the request path for a string no one would run. Generous enough that
# nothing legitimate reaches it, and it fails closed.
_MAX_COMMAND_CHARS = 100_000
_OVERSIZE_DETAIL = "command too long to read"
# `find -exec CMD ;` and friends run CMD themselves, so CMD is a command in
# this text even though it is nowhere near the head of it.
_EXEC_PREDICATES = frozenset({"-exec", "-execdir", "-ok", "-okdir"})
# Redirections are punctuation, not things a command acts on. Counting them
# as operands made `chmod +x run.sh 2>/dev/null` read as naming a path
# outside the project.
_REDIRECT_OPERATORS = frozenset({
    ">", ">>", "<", "<<", "<<<", "2>", "2>>", "&>", "&>>", "1>", "1>>",
    # Spellings the first pass missed. `&>` is the commonest single-file
    # capture of both streams, `>&` is its older form and `>|` forces the
    # clobber. All three write the *next* token, and without them here that
    # token stayed in the operand list rather than being graded as a write.
    ">&", ">|", "&>|", "2>&", "1>&",
})


#: Writing here discards the output; nothing is overwritten that anyone could
#: care about, and `2>/dev/null` on an ordinary command is the commonest
#: redirect there is. Treating these as files outside the project floored
#: `rm -rf build > /dev/null`.
_DISCARD_SINKS = frozenset({
    "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "NUL", "nul",
})

#: A redirection that *writes* its target. `<` and friends read, so a read
#: redirect names a file the command consumes rather than one it truncates.
#: The optional `|` is the forced-clobber form, `>|`.
_WRITE_REDIRECT = re.compile(r"^(?:\d*|&)(?:>>|>)\|?(?P<rest>.*)$")


def _write_redirect_target(token: str) -> tuple[bool, str | None]:
    """Whether this token opens a write redirection, and its attached file.

    The second element is the file when it is written against the operator
    (`>log`), and ``None`` when the file is the next token (`> log`).

    `>&1`, `2>&1` and `>&-` duplicate a descriptor and name no file. A bare
    `>&` is different: it is the `&>` spelling, and its file *is* the next
    token, so an `&`-prefixed remainder cannot simply be dismissed.
    """

    match = _WRITE_REDIRECT.match(token)
    if match is None:
        return False, None
    rest = match.group("rest")
    if rest.startswith("&"):
        tail = rest[1:]
        if tail and (tail.isdigit() or tail == "-"):
            return False, None
        return True, tail or None
    return True, rest or None


def redirect_targets(args: list[str]) -> list[str]:
    """The files this invocation writes to through a redirection.

    `_strip_redirects` takes these out of the operand list, and must: `rm -rf
    build > log` deletes `build`, not `log`, and grading `log` as an operand of
    `rm` is what made ordinary redirects look like deletes outside the project.

    They are still paths the command writes, though. `> ~/.bashrc` truncates
    it, and removing the redirect from consideration entirely -- which is what
    fixed the false positives -- meant nothing graded the destination at all.
    So they come back here, separately, for the floor to judge as what they
    are: a file this command overwrites.

    `>&1` and `2>&1` duplicate a file descriptor and name no file, so a target
    starting with `&` is not one.
    """

    targets: list[str] = []
    expect = False
    for token in args:
        if expect:
            expect = False
            if (
                token
                and not token.startswith(("&", ">", "<"))
                and token not in _DISCARD_SINKS
            ):
                targets.append(token)
            continue
        writes, attached = _write_redirect_target(token)
        if not writes:
            continue
        if attached is None:
            expect = True
        elif attached not in _DISCARD_SINKS:
            targets.append(attached)
    return targets


def _strip_redirects(args: list[str]) -> list[str]:
    kept: list[str] = []
    skip_next = False
    for token in args:
        if skip_next:
            skip_next = False
            continue
        if token in _REDIRECT_OPERATORS:
            skip_next = True
            continue
        writes, attached = _write_redirect_target(token)
        if writes and attached is None:
            # `>|` and `>&` carry their file in the next token. Without this
            # the operator was dropped for holding a `>` while the file stayed
            # behind as an operand of the command.
            skip_next = True
            continue
        if any(ch in token for ch in "<>"):
            continue
        kept.append(token)
    return kept
_EXEC_TERMINATORS = frozenset({";", "+"})


_FIND_LEADING_OPTIONS = frozenset({"-H", "-L", "-P", "-O0", "-O1", "-O2", "-O3", "-d"})


def _find_start_points(args: list[str]) -> list[str]:
    """Where a `find` starts looking, which is where its matches come from.

    Defaults to `.` the way find does, so a bare `find -name x -delete`
    is read against the current directory rather than nothing.
    """

    points: list[str] = []
    index = 1
    # `-H`, `-L`, `-P` and the debug/optimiser options come *before* the paths,
    # so treating the first dash as the end of the list collapsed
    # `find -L /etc -delete` to a start point of `.` -- a delete outside the
    # project reading as one inside it.
    while index < len(args) and args[index] in _FIND_LEADING_OPTIONS:
        index += 1
    while index < len(args):
        token = args[index]
        if token.startswith("-") or token in {"(", ")", "!"}:
            break
        points.append(token)
        index += 1
    return points or ["."]


def _find_matches(points: list[str]) -> list[str]:
    """What a find reaches: something *under* each start point, never the point.

    The distinction decides the verdict. A start point of `.` is the project
    root, which is deliberately not workspace-scoped -- deleting the project
    is not an edit to it -- so judging the point itself floored
    `find . -name '*.pyc' -delete`. What find actually deletes is each match,
    which is under the point, and that is ordinary work inside the project.
    """

    return [f"{point.rstrip('/')}/{{}}" for point in points]


#: Grouping brackets, each mapped to its partner, so an unmatched bracket can
#: be told from one that belongs to something else -- a brace list, `${VAR}`.
_OPENERS = {"(": ")", "{": "}"}
_CLOSERS = {")": "(", "}": "{"}


def _strip_grouping(stage: str) -> str:
    """`( cmd )` and `{ cmd; }` run `cmd`, so the brackets come off.

    Without this the parenthesis kept the command out of head position and a
    subshell was a way to not be graded at all: `(chmod 777 /srv)` cleared.

    Stripping a matched *pair* is not enough, because the chain is split first:
    `(cd /srv && rm -rf app)` arrives here as two parts, so one bracket is
    glued to the front of `cd` and the other to the end of `app`. `(cd` is not
    `cd`, so the directory was lost and `app` was then placed against the
    workspace and called the project's own -- the bracket became the hiding
    place this function exists to close. So an unmatched bracket on either end
    comes off too, which is also what makes `{ cd /srv; rm -rf app; }` grade
    as the two commands it runs.
    """

    text = stage.strip()
    # Walked as two indices into one string rather than by reslicing it. Each
    # `text = text[1:]` copies the whole stage, and each `text.count(...)`
    # reads all of it, so a line ending in 99k brackets cost 12s inside the
    # request path -- more than master spends on the entire check.
    counts = {bracket: text.count(bracket) for bracket in "(){}"}
    start, end = 0, len(text)

    def trim_front() -> None:
        nonlocal start
        while start < end and text[start] in " \t":
            start += 1

    def trim_back() -> None:
        nonlocal end
        while end > start:
            char = text[end - 1]
            if char not in " \t;":
                return
            if char == ";" and end - 2 >= start and text[end - 2] == "\\":
                # `\;` is one token, and it is the spelling a shell actually
                # passes for `find -exec`. Consuming the `;` left a dangling
                # backslash that `_tokens` could not parse, so the stage
                # tokenised to nothing and was dropped ungraded.
                return
            end -= 1

    # A matched pair is a group, and `( cmd )` runs `cmd`.
    while (
        end - start >= 2
        and text[start] in _OPENERS
        and text[end - 1] == _OPENERS[text[start]]
    ):
        counts[text[start]] -= 1
        counts[text[end - 1]] -= 1
        start += 1
        end -= 1
        trim_front()
        trim_back()
    # Then whatever is left glued to an end after the chain split -- and only
    # that. A bracket whose partner is inside this text is doing some other
    # job, and taking it off broke the thing it belongs to: `rm -rf {src,.git}`
    # became `rm -rf {src,.git`, a single token resolving to one in-project
    # path, so `.git` was no longer `.git` and the delete floor waved it
    # through.
    while (
        start < end
        and text[start] in _OPENERS
        and counts[text[start]] > counts[_OPENERS[text[start]]]
    ):
        counts[text[start]] -= 1
        start += 1
        trim_front()
    while (
        end > start
        and text[end - 1] in _CLOSERS
        and counts[text[end - 1]] > counts[_CLOSERS[text[end - 1]]]
    ):
        counts[text[end - 1]] -= 1
        end -= 1
        trim_back()
    trimmed = text[start:end].strip()
    # Not `rstrip(";")`. `\;` is one token -- the spelling a shell passes for
    # `find -exec` -- and taking the `;` off it left a dangling backslash that
    # `_tokens` could not parse, so the entire stage tokenised to nothing and
    # was dropped ungraded.
    while trimmed.endswith(";") and not trimmed.endswith("\\;"):
        trimmed = trimmed[:-1].strip()
    return trimmed


def _background_segments(part: str) -> list[str]:
    """Split on a single `&`, which ends a command as surely as `;` does.

    ``split_command_chain`` keeps `&&` intact and never cut a lone `&`, so
    everything after one went ungraded: `echo hi & chmod 777 /srv` cleared.
    """

    segments: list[str] = []
    current: list[str] = []
    quote: str | None = None
    index = 0
    while index < len(part):
        char = part[index]
        if quote is not None:
            current.append(char)
            if char == quote:
                quote = None
            index += 1
            continue
        if char in "'\"":
            quote = char
            current.append(char)
            index += 1
            continue
        if char == "&":
            if part[index + 1 : index + 2] == "&":
                current.append("&&")
                index += 2
                continue
            if part[index + 1 : index + 2] == ">" or (current and current[-1] == ">"):
                # `&>`, `&>>` and `>&` are each one redirection operator.
                # Splitting here first turned `npm test &> ~/.bashrc` into
                # `npm test` and a headless `> ~/.bashrc`, so the destination
                # was never graded; `>&` broke the same way with the `&` on
                # the other side of the arrow.
                current.append(char)
                index += 1
                continue
            segments.append("".join(current))
            current = []
            index += 1
            continue
        current.append(char)
        index += 1
    segments.append("".join(current))
    return [segment for segment in (s.strip() for s in segments) if segment]


#: `xargs` takes the paths it acts on from stdin, so the command it runs looks
#: like one naming nothing at all.
_STDIN_CONSUMERS = frozenset({"xargs"})


def _upstream_targets(args: list[str]) -> tuple[str, ...]:
    """The paths this stage's output will name.

    For a `find`, its start points -- the same substitution `_exec_payloads`
    makes for `{}`. For anything else its operands, with a pattern reduced to
    the directory holding it: `*.tmp` names files in the current directory and
    `build/*.o` names files in `build`.
    """

    if not args:
        return ()
    if _token_basename(args[0]) == "find":
        return tuple(_find_start_points(args))
    # Imported here, not at module scope: `paths` imports this module, so the
    # dependency only runs one way. Sharing the one definition of what makes a
    # token unplaceable beats a second copy of that character set here.
    from local_runtime.harness.auto_review.paths import placeable_prefix

    reduced: list[str] = []
    for operand in args[1:]:
        if operand.startswith("-"):
            continue
        prefix = placeable_prefix(operand)
        if prefix is None:
            reduced.append(operand)
            continue
        reduced.append(prefix.rsplit("/", 1)[0] if "/" in prefix else ".")
    return tuple(reduced)


def _consumes_stdin(tokens: list[str], head: int) -> bool:
    """Whether the launchers in front of the command feed it from stdin.

    Read from the wrapper prefix rather than from the command itself, because
    `_command_head` has already stepped over the `xargs` by the time there is
    an argument list to look at -- `xargs rm -f` arrives here as `rm -f`.
    """

    return any(_token_basename(token) in _STDIN_CONSUMERS for token in tokens[:head])


def _with_upstream(
    args: list[str], upstream: tuple[str, ...], consumes_stdin: bool
) -> list[str]:
    """``args`` with the producing stage's paths supplied, for an `xargs`.

    `find . -name '*.pyc' | xargs rm -f` deletes files under `.`, but `rm`'s
    own operand list is empty -- and an empty list is deliberately read as "no
    resolvable target" rather than "inside the project", so it was a hard
    floor while the identical `find . -name '*.pyc' -exec rm -f {} +` is exempt
    as ordinary work. Clearing build artefacts is the same act either way, and
    the paths are knowable: they are the producer's.

    Nothing is supplied when the producer named no path of its own, so
    `xargs rm -f < list.txt` -- a list this walk cannot read -- stays a floor,
    and an operand the consumer names itself is kept, so
    `cat urls.txt | xargs rm -rf /srv` still floors on `/srv`.
    """

    if not args or not upstream or not consumes_stdin:
        return args
    # `_find_matches`, not the paths themselves: what comes down the pipe is
    # something *under* each of them, never the directory itself. The
    # distinction is the whole verdict here -- the project root is deliberately
    # not workspace-scoped, so supplying `.` would have floored
    # `find . -name '*.pyc' | xargs rm -f` for deleting the project. Sharing
    # the helper with `_exec_payloads` is what makes the two spellings of this
    # command agree by construction rather than by coincidence.
    supplied = _find_matches(list(upstream))
    if any(token == "{}" for token in args[1:]):
        return [token for token in args if token != "{}"] + supplied
    return list(args) + supplied


def _exec_payloads(args: list[str]) -> list[list[str]]:
    """The commands a `find`-style `-exec` predicate runs.

    `{}` stands for each file found, which is somewhere under the start
    point, so the start point is substituted for it. Leaving the placeholder
    as a literal meant it resolved to no path at all and
    `find . -name '*.pyc' -exec rm -f {} +` floored -- clearing build
    artefacts in your own project, which is exactly as ordinary as
    `rm -rf __pycache__` and is exempt when written that way.
    """

    start_points = _find_start_points(args) if _token_basename(args[0]) == "find" else []
    payloads: list[list[str]] = []
    index = 0
    while index < len(args):
        if args[index] not in _EXEC_PREDICATES:
            index += 1
            continue
        index += 1
        payload: list[str] = []
        while index < len(args) and args[index] not in _EXEC_TERMINATORS:
            payload.append(args[index])
            index += 1
        if payload:
            if "{}" in payload and start_points:
                payloads.extend(
                    [match if token == "{}" else token for token in payload]
                    for match in _find_matches(start_points)
                )
            else:
                payloads.append(payload)
        index += 1
    return payloads


def _invocations(
    command: str, depth: int = 0, cwd: str | None = None
) -> list[tuple[list[str], str | None, list[str]]]:
    """Every command this text runs: ``(its tokens, its cwd, what it writes)``.

    One place that answers "what does the shell actually run here", so the
    detectors can each grade a command rather than re-deriving where the
    commands are. It was grading the head of each pipeline stage, which is
    only *one* of the commands in a line: `find . -exec chmod 777 {} +` runs
    a chmod that is not in head position, `bash -c 'cd /srv && chmod 777 app'`
    hides one behind a `&&` inside a payload, and both went unseen.

    The directory travels with each command because a relative path means
    nothing without it. `cd /srv && rm -rf x` deletes `/srv/x`, and resolving
    `x` against the workspace instead is what lets a delete outside the
    project read as ordinary work inside it. A `cd` applies to what follows
    it in its own chain, which is how the shell applies it.

    Chains are split as well as pipes, `sh -c` payloads are descended into as
    their own text, and `-exec` payloads are taken as commands in their own
    right. Unparseable stages drop out and are gated by the caller.
    """

    return [
        (list(args), cwd_of, list(writes))
        for args, cwd_of, writes in _walk(command, depth, cwd)
    ]


#: Above this, a command is not memoised. The cache keeps the command text
#: alive for the life of the process, and that text is attacker-influenced, so
#: the two bounds are chosen together: at most `_CACHE_ENTRIES` of at most this
#: length, which caps retention at a few tens of MB instead of the several
#: hundred an unbounded 100,000-character key would allow.
#:
#: The entry count is small on purpose. What the cache was added for is one
#: command's *own* nested subtrees collapsing to one walk each, which is a
#: handful of entries; holding thousands of whole command lines was never the
#: point. A command longer than this is walked each time it is classified --
#: about 0.6 s at 80,000 characters -- which is the accepted cost for not
#: retaining it, and still well inside the model call it replaces.
_MAX_CACHED_COMMAND_CHARS = 32_768


def _walk(
    command: str, depth: int, cwd: str | None
) -> tuple[tuple[tuple[str, ...], str | None, tuple[str, ...]], ...]:
    """One walk, memoised unless the text is too big to be worth retaining.

    Every call -- the top level and each descent into a nested payload -- comes
    through here, so no single large string enters the cache at any depth.
    """

    if len(command) > _MAX_CACHED_COMMAND_CHARS:
        return _invocations_uncached(command, depth, cwd)
    return _invocations_cached(command, depth, cwd)


_CACHE_ENTRIES = 512


@lru_cache(maxsize=_CACHE_ENTRIES)
def _invocations_cached(
    command: str, depth: int, cwd: str | None
) -> tuple[tuple[tuple[str, ...], str | None, tuple[str, ...]], ...]:
    """``_invocations_uncached``, memoised on the command text.

    Separate from the walk so a command too long to be worth retaining can run
    the same code without entering the cache -- see
    ``_MAX_CACHED_COMMAND_CHARS``.
    """

    return _invocations_uncached(command, depth, cwd)


def _invocations_uncached(
    command: str, depth: int, cwd: str | None
) -> tuple[tuple[tuple[str, ...], str | None, tuple[str, ...]], ...]:
    """The walk itself.

    Each level tokenises the whole command, and a substitution's text is also
    part of its parent's stage, so a nest that doubles at every level was
    re-scanned exponentially: 1.8 MB of nesting took seconds of CPU in the
    request path. Identical subtrees now collapse to one walk.
    """

    if depth > _MAX_DESCENT:
        return ((((_UNREAD_PAYLOAD,), cwd, ()),) if command.strip() else ())
    found: list[tuple[tuple[str, ...], str | None, tuple[str, ...]]] = []
    for inner in _command_substitutions(command):
        found.extend(_walk(inner, depth + 1, cwd))
    current = cwd
    for part in split_command_chain(command):
        for segment in _background_segments(part):
            upstream: tuple[str, ...] = ()
            for raw_stage in _pipeline_stages(_strip_grouping(segment)):
                stage = _strip_grouping(raw_stage)
                tokens = _tokens(stage)
                head = _command_head(tokens) if tokens else None
                raw = tokens[head:] if head is not None else []
                args = _strip_redirects(raw)
                writes = tuple(redirect_targets(raw))
                # `head is None` is folded in rather than returned on earlier:
                # it is one of the three ways a stage holding text yields no
                # command, and it also narrows `head` for the calls below.
                if head is None or not args:
                    # Text that yields no command is not an empty stage, and
                    # the three ways it can happen all used to `continue`:
                    # tokens that would not parse, a head the walk cannot
                    # place, and an operand list that is nothing but
                    # redirects. Dropping the stage left whatever it ran
                    # ungraded. Hand it to the floor as unreadable, the way an
                    # over-deep payload already is, and keep any redirect
                    # target so a bare `> ~/.bashrc` is still judged as the
                    # write it is.
                    if stage.strip():
                        found.append(((_UNREAD_PAYLOAD,), current, writes))
                    upstream = ()
                    continue
                # Read before the substitution, so what the *next* stage
                # inherits is this stage's own paths and not ones piped into it.
                produced = _upstream_targets(args)
                args = _with_upstream(args, upstream, _consumes_stdin(tokens, head))
                upstream = produced
                # Only this invocation: a `cd` carries down the chain, a
                # wrapper's own directory does not.
                here = current
                directory = wrapper_directory(tokens, head)
                if directory is not None:
                    here = _under(here, directory)
                if _token_basename(args[0]) == "cd":
                    target = next(
                        (arg for arg in args[1:] if not arg.startswith("-")), None
                    )
                    if target is not None:
                        current = _under(current, target)
                    continue
                found.append((tuple(args), here, writes))
                for payload in _exec_payloads(args):
                    # The payload is a command in its own right, so it gets
                    # the same treatment: a launcher stepped over and an
                    # `sh -c` descended into. Taken raw, `find /etc -exec
                    # sudo chmod 777 {} +` looked like a `sudo`, and the
                    # detectors read `args[0]` and bailed.
                    p_head = _command_head(list(payload))
                    if p_head is None:
                        continue
                    found.append((
                        tuple(_strip_redirects(payload[p_head:])),
                        here,
                        tuple(redirect_targets(payload[p_head:])),
                    ))
                    p_script = _shell_c_script(list(payload), p_head)
                    if p_script:
                        found.extend(
                            _walk(p_script, depth + 1, here)
                        )
                script = _shell_c_script(tokens, head)
                if script:
                    found.extend(_walk(script, depth + 1, here))
    return tuple(found)


def _rm_has_recursive_or_force_flag(args: list[str]) -> bool:
    for token in args:
        lowered = token.lower()
        if lowered in {"--recursive", "--force"}:
            return True
        if (
            token.startswith("-")
            and not token.startswith("--")
            and ("r" in lowered or "f" in lowered)
        ):
            return True
    return False


def _under(directory: str | None, arg: str) -> str:
    """``arg`` as git will resolve it from ``directory``.

    Joined as text with a forward slash rather than through ``Path``, which
    would spell the result with backslashes on Windows and stop the path walk
    recognising its own separator.
    """

    if directory is None or arg.startswith("-") or arg == "--":
        return arg
    if arg.startswith(("/", "\\")) or (len(arg) > 1 and arg[1] == ":"):
        return arg
    return f"{directory.rstrip('/')}/{arg}"


#: A command word like `name()` or `name(){`: a shell function being defined,
#: rather than a program being run.
_FUNCTION_DEFINITION = re.compile(r"\(\)\s*\{?$")


def defines_a_function(invocations: Iterable[tuple[list[str], str | None, list[str]]]) -> bool:
    """Whether these invocations define a shell function rather than run a program.

    A caller that wants to know what a command touches gets nothing useful
    here: the body is not run yet, and nothing says what it will do when it is
    called. `:(){ :|:& };:` is the case that matters -- it names no path at
    all, so every path check clears it, and calling it exhausts the machine.

    Takes the walk's own output rather than the text, so a caller that already
    has it does not pay for a second walk -- which on a command too long to
    memoise is the whole cost (see ``_MAX_CACHED_COMMAND_CHARS``).
    """

    return any(
        bool(args) and _FUNCTION_DEFINITION.search(args[0]) is not None
        for args, _, _ in invocations
    )


#: Programs that run their operand as another user. Kept here with the walk:
#: whether a line elevates is a fact about how the line decomposes.
_ELEVATORS = frozenset({"sudo", "doas", "su", "runuser", "pkexec"})


def mentions_an_elevator(command: str, depth: int = 0) -> bool:
    """Whether anything this line runs is a privilege elevator.

    `sudo npm test` is not `npm test`. The walk steps over launchers so the
    real command can be graded, and that is exactly what hides the elevation
    from a check on the command word -- so it is looked for in the raw tokens.

    Those tokens have to be followed into payloads too, or the hiding place the
    walk exists to close reopens for this one check: `sh -c 'sudo npm test'`
    keeps its payload inside a single token, and a scan of the tokens found
    nothing to object to. Descended only where the walk descends -- an `sh -c`
    script, a `find -exec` payload -- so a `sudo` written inside a commit
    message is still just text.
    """

    if depth > _MAX_DESCENT:
        # Deeper than the walk itself reads. Fail closed, as the walk does.
        return True
    for segment in split_command_chain(command):
        for raw_stage in _pipeline_stages(_strip_grouping(segment)):
            tokens = _tokens(_strip_grouping(raw_stage))
            if any(_token_basename(token) in _ELEVATORS for token in tokens):
                return True
            head = _command_head(tokens)
            if head is None:
                continue
            if any(
                _token_basename(token) in _ELEVATORS
                for payload in _exec_payloads(tokens[head:])
                for token in payload
            ):
                return True
            script = _shell_c_script(tokens, head)
            if script and mentions_an_elevator(script, depth + 1):
                return True
    return False


