"""Which paths a command names, and where they sit relative to the workspace.

The floor keeps asking the same question in different words -- is this inside
the project, or outside it -- and the answer is a path comparison, not a tier.
Those comparisons live here so they can be read on their own: what a command's
path arguments are, which region a path falls in, and whether one region
contains another.

``Path.resolve`` is what settles it, which means symlinks and ``..`` are
followed before the comparison rather than matched as text.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from pathlib import Path
from typing import TYPE_CHECKING

from local_runtime.harness.auto_review.shell_walk import _tokens, _under

if TYPE_CHECKING:
    # Annotation only; a real import would be circular, and
    # ``from __future__ import annotations`` keeps the reference lazy.
    from local_runtime.harness.auto_review.policy import TrustBoundary


def _is_inside(path_value: str, root: Path | None) -> bool:
    """True when the path stays under the workspace root."""

    if root is None:
        return False
    try:
        candidate = Path(path_value).expanduser()
        resolved = (root / candidate).resolve() if not candidate.is_absolute() else candidate.resolve()
        resolved.relative_to(Path(root).resolve())
        return True
    except (ValueError, OSError, RuntimeError):
        return False


def command_path_targets(command: str, boundary: TrustBoundary) -> list[str]:
    """The filesystem paths a command names as operands, resolved.

    Used to decide whether a destructive action the user already approved and a
    new one are aimed at the same place. Flags and the binary itself are not
    operands; a token has to look like a path to count, so `rm -rf build` and
    `rm -rf ./build/` resolve to the same answer and `rm -rf` on its own
    resolves to nothing -- which denies the generalisation rather than widening
    it, because an empty target set never matches a region.
    """

    targets: list[str] = []
    for token in _tokens(command)[1:]:
        if not token or token.startswith("-"):
            continue
        if is_unplaceable(token) or "~" in token:
            # A variable or a glob is not expanded at review time, so what it
            # would hit cannot be read. Returning nothing refuses the scoping
            # rather than widening it: `rm -rf build/*` is not known to stay
            # inside the workspace, so it keeps asking.
            return []
        if not ("/" in token or token.startswith(".") or token.isidentifier()):
            continue
        try:
            candidate = Path(token).expanduser()
            root = boundary.workspace_root
            if candidate.is_absolute():
                resolved = candidate
            else:
                resolved = (root / candidate) if root else candidate
            targets.append(str(resolved.resolve()))
        except (ValueError, OSError, RuntimeError):
            # Unresolvable means unknown, and unknown must not match a region.
            return []
    return targets


#: Characters that mean the path is decided by the shell when it runs, not by
#: this text. `~` is deliberately not here: it expands to one known place, and
#: ``Path.expanduser`` can place it.
_UNEXPANDABLE = "$`*?["

#: A brace *expansion*: `{a,b}` and `{1..3}` each name several paths, so the
#: text no longer decides which. Holding no glob character, `{src,.git}` was
#: placed as one literal path, found inside the project, and `rm -rf
#: {src,.git}` cleared a floor that `rm -rf .git` does not.
#:
#: A comma or a range is required, which is what keeps `{}` out: that is
#: find's placeholder for the match it found, and the detectors read it as a
#: path under the start point. Treating it as an expansion floored
#: `find . -name '*.pyc' -exec rm -f {} +`, ordinary work in any project.
_BRACE_EXPANSION = re.compile(r"\{[^{}]*(?:,|\.\.)[^{}]*\}")


def _unplaceable_from(token: str) -> int | None:
    """Where this token stops naming a path the text decides, if it does."""

    cuts = [token.index(ch) for ch in _UNEXPANDABLE if ch in token]
    expansion = _BRACE_EXPANSION.search(token)
    if expansion is not None:
        cuts.append(expansion.start())
    return min(cuts) if cuts else None


def is_unplaceable(token: str) -> bool:
    """Whether the shell, not this text, decides which paths ``token`` names."""

    return _unplaceable_from(token) is not None


def placeable_prefix(token: str) -> str | None:
    """The leading part of ``token`` that is still a path, or None if all of it is.

    `*.tmp` gives ``""`` -- the current directory, which is where its matches
    are -- and `build/*.o` gives `build/`. A token with nothing to expand gives
    None, because it needs no reduction.
    """

    cut = _unplaceable_from(token)
    return None if cut is None else token[:cut]


def operand_prefixes(
    invocations: Iterable[tuple[list[str], str | None, list[str]]],
) -> list[tuple[str, str | None]]:
    """Each path-shaped operand, truncated at its first unexpandable character.

    ``command_path_targets`` answers a different question -- "which exact paths
    does this name" -- and refuses the *whole* command when one operand holds a
    variable or a glob, because a scope must never be widened by a guess.

    A trust check needs the opposite shape. An operand that cannot be placed
    exactly is still evidence of where the command reaches, and discarding it
    is what let `cp -r ~/.ssh .` pass as the project's own work: the list came
    back empty, and "every path is inside" is vacuously true of no paths.

    So each operand is kept, truncated at the first character that stops it
    being read: `src/*` becomes `src/`, which can be placed and is inside the
    project, while `${HOME}/.ssh` becomes nothing, which cannot be placed at
    all and must not be treated as inside anything.

    Takes the walk's invocations rather than the text, which is what makes a
    `cd` apply and keeps a redirect destination out: `2>/tmp/err.log` is not
    an operand of `make`, and reading it as one made the same scratch log
    trusted or reviewed according to whether a space followed the operator.
    """

    prefixes: list[tuple[str, str | None]] = []
    for args, cwd, _writes in invocations:
        for index, token in enumerate(args):
            if not token or token.startswith("-"):
                continue
            if index == 0 and not _written_as_a_path(token):
                # A bare command word is a PATH lookup, not a path: `npm` says
                # nothing about where it reaches, and placing it under the
                # workspace would be a fiction. A command word *written* as a
                # path says exactly where the program comes from, and skipping
                # the whole of `args[0]` to avoid the first case let the second
                # through: `/srv/app/run.sh` ran as the project's own work.
                continue
            if not (_written_as_a_path(token) or token.isidentifier()):
                continue
            cut = _unplaceable_from(token)
            prefixes.append((token if cut is None else token[:cut], cwd))
    return prefixes


def _written_as_a_path(token: str) -> bool:
    """Whether this token spells a location rather than naming a program.

    `~` counts wherever it sits, not only at the front, because that is the
    one way a token with no separator in it can still reach out of the
    project: `cp -r {a,~} dst` copies the whole home directory in, and a token
    shaped like neither a path nor an identifier was dropped unexamined.
    ``command_path_targets`` has always refused a `~` anywhere for the same
    reason.
    """

    return "/" in token or "~" in token or token.startswith(".")


def path_region(target: str, boundary: TrustBoundary) -> str | None:
    """The directory an approval of ``target`` extends to, if any.

    The parent, so approving `rm -rf build/` covers `dist/` beside it -- which
    is what people mean by "and the adjacent ones". Bounded two ways: inside
    the workspace the project is the natural limit, and outside it the parent
    has to be specific enough that "adjacent" still means something. A parent
    of `/`, `/home` or `/home/alice` is refused, so an approval can never
    spread across a machine or a whole account.
    """

    try:
        parent = Path(target).resolve().parent
    except (ValueError, OSError, RuntimeError):
        return None
    root = boundary.workspace_root
    if root is not None:
        try:
            resolved_root = Path(root).resolve()
            if parent == resolved_root or resolved_root in parent.parents:
                return str(parent)
        except (ValueError, OSError, RuntimeError):
            pass
    return str(parent) if len(parent.parts) >= 4 else None


def is_inside_region(target: str, region: str) -> bool:
    """Whether ``target`` sits in ``region`` without being it or escaping it."""

    try:
        resolved = Path(target).resolve()
        base = Path(region).resolve()
    except (ValueError, OSError, RuntimeError):
        return False
    if resolved == base:
        # Approving something in a directory is not approving the directory.
        return False
    try:
        relative = resolved.relative_to(base)
    except ValueError:
        return False
    # Version control is how the rest of this is recoverable; never include it.
    return ".git" not in relative.parts and ".git" not in base.parts


#: Writing here destroys nothing anyone keeps: a scratch sink. `2>/tmp/err.log`
#: on a build is one of the commonest things a command does, and flooring it
#: made the mode need a human for `pytest -q > /tmp/test.log` -- the exact
#: class of prompt that gets auto mode switched off.
_SCRATCH_ROOTS = (
    "/tmp",
    "/var/tmp",
    "/private/tmp",
    "/private/var/tmp",
    "/dev/shm",
    # macOS's per-user temporary folder ($TMPDIR).
    "/private/var/folders",
)

#: Directories that hold the system's own files. Truncating one of these is
#: the act the redirect finding is for.
_SYSTEM_ROOTS = (
    "/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/boot",
    "/lib",
    "/lib64",
    "/opt",
    "/srv",
    "/var",
    "/sys",
    "/proc",
    "/System",
    "/Library",
    "/Applications",
    "/Windows",
    "/Program Files",
    # On macOS /etc and /var are links into /private, and paths are resolved
    # before they are compared.
    "/private/etc",
    "/private/var",
)


def redirect_stays_local(target: str, cwd: str | None, boundary: TrustBoundary) -> bool:
    """Whether a redirect writes where the project's own work may write.

    Inside the workspace, or a scratch directory. Both halves are a fix for
    the same mistake. `pytest > /tmp/test.log` is ordinary work, and flooring
    it was the regression people would have switched the mode off over; but
    `> /home/other/x`, `> /mnt/data/db.sqlite` and `> /dev/sda` are not
    ordinary work either, and the narrowing that stopped flooring them left
    them *trusted*, which is worse than where it started.

    Discard sinks never reach here -- ``redirect_targets`` drops them -- so
    `> /dev/null` costs nothing.
    """

    if not target or is_unplaceable(target):
        # `> $OUT` is a destination the shell picks when it runs. "Inside the
        # workspace" is a claim about where a path is, and there is no path
        # here yet to make it about -- so there is nothing to trust.
        return False
    placed = _under(cwd, target)
    if _is_inside(placed, boundary.workspace_root):
        return True
    try:
        resolved = Path(placed).expanduser()
        if boundary.workspace_root is not None and not resolved.is_absolute():
            resolved = boundary.workspace_root / resolved
        posix = str(resolved.resolve()).replace("\\", "/")
    except (ValueError, OSError, RuntimeError):
        # Unreadable destination: fail closed, as the floor does.
        return False
    return any(posix == root or posix.startswith(root + "/") for root in _SCRATCH_ROOTS)


def overwrites_protected_state(target: str, cwd: str | None, boundary: TrustBoundary) -> bool:
    """Whether a redirect to ``target`` destroys user or system state.

    The floor is for the irreversible, the exfiltrating and the
    security-degrading. "Not under the workspace" is a much larger set than
    that -- it contains every scratch log -- so the destination is judged by
    what it can destroy: a system directory, or the user's own files outside
    the project. Everything else is left to the ordinary path rules, which
    still decline to *trust* a command writing outside the workspace; they
    just do not make it a hard stop.
    """

    placed = _under(cwd, target)
    try:
        resolved = Path(placed).expanduser()
        if boundary.workspace_root is not None and not resolved.is_absolute():
            resolved = boundary.workspace_root / resolved
        text = str(resolved.resolve())
    except (ValueError, OSError, RuntimeError):
        # Unreadable destination: fail closed, as everything else here does.
        return True
    posix = text.replace("\\", "/")
    # The user's own files come first: a home folder can itself sit under a
    # scratch or system root (a temporary home, /var/root).
    try:
        home = str(Path("~").expanduser().resolve()).replace("\\", "/")
    except (ValueError, OSError, RuntimeError):
        return True
    if posix == home or posix.startswith(home + "/"):
        return True
    if any(posix == root or posix.startswith(root + "/") for root in _SCRATCH_ROOTS):
        return False
    return any(posix == root or posix.startswith(root + "/") for root in _SYSTEM_ROOTS)


def names_a_path(value: str) -> bool:
    """Whether any token in this text is shaped like a filesystem path.

    The discriminator between a command and a sentence about one. `chmod 777
    /srv/app` names its target; `chmod 777 deployment files` names two English
    words, and grading it produced a review about text nothing would run.
    """

    return any(looks_like_path(token) for token in (_tokens(value) or value.split()))


def looks_like_path(value: str) -> bool:
    """Cheap test for "this string is a filesystem path, not a sentence"."""

    candidate = value.strip()
    if not candidate or " " in candidate.strip().rstrip():
        # A lone token may still be a path; a sentence is not. Checked against
        # the first whitespace-delimited token below.
        candidate = candidate.split()[0] if candidate.split() else ""
    if not candidate:
        return False
    return "/" in candidate or "\\" in candidate or candidate.startswith(".") or candidate.startswith("~")
