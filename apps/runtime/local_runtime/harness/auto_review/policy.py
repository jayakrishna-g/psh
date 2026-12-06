"""The floor auto-review may never cross, and the tiers below it.

Auto mode replaces a synchronous human approval with a model's judgement. That
is only safe if a class of actions is never delegated at all: the reviewer is a
model, it can be wrong, and a tool payload is attacker-influenced text. So the
decision is layered, and only the middle layer is the model's to make:

1. ``Tier.ALLOWLIST`` — reads, searches, navigation. Never reviewed.
2. ``Tier.IN_PROJECT_WRITE`` — writes inside the workspace. Not reviewed:
   they are recoverable through version control, which is the actual safety
   property, and reviewing them would spend a model call per edit.
3. ``Tier.REVIEWABLE`` — everything else. This is what the reviewer grades.
4. ``Tier.FLOOR`` — irreversible, exfiltrating, security-degrading, or
   reaching people outside the workspace. Always a human, in every mode.

The floor is matched broadly and fail-safe, so anything unparseable stays gated rather than
being waved through.

Everything here is a pure function of (tool, args, workspace) so the floor can
be tested exhaustively without a model or a runtime.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Any

from local_runtime.harness.auto_review.commands import (
    _CHMOD_DETAIL_ORDER,
    _RM_DETAIL,
    _UNCONFINED_LEASE_DETAIL,
    _invocation_chmod,
    _invocation_deletes,
    _invocation_is_unconfined_leased_push,
    _invocation_reaches_beyond,
)
from local_runtime.harness.auto_review.egress import (
    _NETWORK_SEND,
    _SECRET_PATH,
    _UPLOAD_SHAPE,
    _host_is_trusted,
    _host_of,
    _transfer_destination,
)
from local_runtime.harness.auto_review.launchers import carries_unread_code
from local_runtime.harness.auto_review.paths import (
    _is_inside,
    command_path_targets,
    is_inside_region,
    is_unplaceable,
    looks_like_path,
    names_a_path,
    operand_prefixes,
    overwrites_protected_state,
    path_region,
    redirect_stays_local,
)
from local_runtime.harness.auto_review.shell_walk import (
    _MAX_COMMAND_CHARS,
    _OVERSIZE_DETAIL,
    _UNREAD_DETAIL,
    _UNREAD_PAYLOAD,
    _invocations,
    _tokens,
    _under,
    defines_a_function,
    mentions_an_elevator,
    split_command_chain,
)
from local_runtime.harness.permissions import EXECUTE_LIKE_TOOLS

__all__ = [
    "declared_read_only",
    "Tier",
    "FloorFinding",
    "TrustBoundary",
    "classify_action",
    "floor_findings",
    "command_path_targets",
    "is_workspace_scoped",
    "command_path_targets",
    "path_region",
    "is_inside_region",
    "split_command_chain",
]


class Tier(StrEnum):
    #  classes in local_runtime; StrEnum would change reprs across the codebase.
    """What kind of handling an action gets under auto mode."""

    ALLOWLIST = "allowlist"
    IN_PROJECT_WRITE = "in_project_write"
    REVIEWABLE = "reviewable"
    FLOOR = "floor"


@dataclass(frozen=True)
class FloorFinding:
    """One reason an action is pinned to the floor."""

    category: str
    detail: str


# Hosts inside the boundary before anyone configures anything. Empty by
# default: an open-source build trusts no organisation's infrastructure. A
# project widens this through ``allowed_hosts`` in ``.cairnly/auto-review.json``;
# entries are domains and match their subdomains (see ``_host_is_trusted``),
# so one line covers a fleet of internal services.
INTERNAL_DOMAINS: frozenset[str] = frozenset()


@dataclass(frozen=True)
class TrustBoundary:
    """What counts as "inside" for this workspace.

    The workspace itself, plus any configured hosts — an action reaching any
    *other* host, org or path is outside until the user says otherwise. Filled
    from ``.cairnly/auto-review.json`` so a team can widen it deliberately.
    """

    workspace_root: Path | None = None
    # Domains as well as exact hosts: an entry covers its subdomains.
    allowed_hosts: frozenset[str] = field(
        default_factory=lambda: frozenset(INTERNAL_DOMAINS)
    )
    allowed_git_remotes: frozenset[str] = field(default_factory=frozenset)
    # Covers the common primary-branch names, not just git's defaults: a repo
    # whose trunk is `develop` had no floor protection on its main shared
    # branch unless someone remembered to configure it. Over-listing costs a
    # review on a branch that happens to share the name; under-listing loses
    # the guarantee entirely, so the list errs long.
    protected_branches: frozenset[str] = field(
        default_factory=lambda: frozenset(
            {"main", "master", "release", "production", "develop", "dev", "trunk", "staging"}
        )
    )
    #: Run a command that stays inside the workspace without reviewing it.
    #:
    #: The workspace is the thing the user pointed the agent at, and version
    #: control is what makes work there recoverable. Reviewing every command
    #: that cannot leave it spent a model call, and often a question, on
    #: `npm test` -- and asked again for `npm test -- --watch`, because a
    #: command's consent is keyed on its exact text. Nothing here relaxes the
    #: floor: a command that reaches the network, a remote, or a path outside
    #: the workspace is graded exactly as before.
    trust_workspace_commands: bool = True


# Built-in plugins' tools that are never reviewed. With their plugin off,
# another plugin can have these names, so from outside they are reviewed like
# any other (``classify_action``).
TODO_TOOLS = frozenset(
    {"read_todos", "write_todos", "add_todo", "update_todo_status", "remove_todo"}
)
PLAN_READ_TOOLS = frozenset({"read_active_plan", "list_plans"})
BUILTIN_PLUGIN_TOOLS = TODO_TOOLS | PLAN_READ_TOOLS

# Tools that only observe. Reviewing these would spend a model call to learn
# nothing: they cannot change state or leave the machine.
#
# These are the console's *actual* advertised names — an earlier version
# guessed (`todo_write`, `plan`) and the guesses were silent no-ops, so a tool
# that should have been free was reviewed and nobody noticed. ``test_policy``
# asserts this set against the live tool surface.
READ_ONLY_TOOLS = frozenset(
    {
        "read",
        "read_file",
        "ls",
        "glob",
        "grep",
        "list_artifacts",
        # Renders an artifact in the desktop's sandbox to look at it: the same
        # page the Artifacts panel shows, nothing written anywhere.
        "view_artifact",
        # Shows a page in the chat, sandboxed; nothing is written or sent.
        "show_html",
        # Draws that page offscreen in the same sandbox to check it.
        "preview_html",
        "list_shells",
        "list_tasks",
        "read_output",
        "task_listen",
        "task_listeners",
    }
) | BUILTIN_PLUGIN_TOOLS

# Tools whose effect is a file in the workspace: every console mutation tool.
# Leaving one out would skip the write-floor *and* keep its content out of the
# payload ledger, which reopens write-then-run.
WRITE_TOOLS = frozenset({"write", "edit", "write_file", "edit_file"})

# The console's file tools, under names any toolset may also use: an MCP
# server's `read` or `write` can do something else entirely. Their tiers above
# describe the console's own tools, so an external call by one of these names
# is reviewed instead (see ``classify_action``).
CONSOLE_FILE_TOOLS = frozenset({"read", "read_file", "ls", "glob", "grep"}) | WRITE_TOOLS

# Writes a new file in the workspace's artifacts/ folder, at a path the runtime
# picks from the title: always an in-project write, and its content goes in the
# payload ledger like any other write. Renaming one only changes its title in
# the registry beside that folder.
ARTIFACT_WRITE_TOOLS = frozenset({"create_artifact", "rename_artifact"})
ARTIFACT_ASSET_TOOL = "add_artifact_asset"

# Tools that run a shell command; the command decides the tier. Kept in step
# with ``permissions.EXECUTE_LIKE_TOOLS`` — ``run_in_background`` is execute-like
# there, and omitting it here meant `rm -rf /` was merely REVIEWABLE when
# launched in the background, on the one shell surface that also outlives the
# foreground timeout.
EXECUTE_TOOLS = frozenset(EXECUTE_LIKE_TOOLS) | frozenset(
    {"bash", "shell", "run_command"}
)




# --------------------------------------------------------------------------
# Floor detectors. Each returns a finding or None for a single command.
# --------------------------------------------------------------------------
#: Shared by the `git` entries that throw away uncommitted work. One string,
#: because the thing they have in common is the thing that matters: git has no
#: copy to restore from afterwards, so no scope makes them ordinary.
_GIT_DISCARDS = "discards uncommitted work"


_DESTRUCTIVE_PATTERNS: tuple[tuple[re.Pattern[str], str, str], ...] = (
    # `--force-with-lease` to a single named ref is deliberately not here.
    # The lease *is* the safety check for that case: the push is refused if
    # that ref moved, so it cannot silently overwrite work that arrived after
    # the last fetch -- which is the whole reason a force push is dangerous.
    # A bare `--force` has no such check and stays on the floor.
    #
    # The lease is not a check when the push is not confined to a named ref.
    # `--all`, `--mirror`, a glob dest and an unexpanded `$VAR` still floor,
    # via `_invocation_is_unconfined_leased_push`. A protected branch in the
    # command also still floors, by substring on the default list (`main`,
    # `master`, `release`, …). Remotes are only checked when
    # `allowed_git_remotes` is configured; the empty default means "not
    # configured", not "trust nothing".
    (re.compile(r"\bgit\s+push\b[^|]*(--force(?!-with-lease)\b|\s-f\b)", re.I), "destructive", "force push"),
    (re.compile(r"\bgit\s+reset\s+--hard\b", re.I), "destructive", "hard reset discards work"),
    # The other ways git throws away work it cannot give back. These are not
    # spatial questions -- `stays_inside_workspace` is about *where* a command
    # points, and all of these point squarely inside the project -- so trust
    # cleared them until they were named here.
    (re.compile(r"\bgit\s+checkout\b[^|]*\s--\s", re.I), "destructive", _GIT_DISCARDS),
    (re.compile(r"\bgit\s+checkout\s+\.(\s|$)", re.I), "destructive", _GIT_DISCARDS),
    (re.compile(r"\bgit\s+restore\b[^|]*--worktree\b", re.I), "destructive", _GIT_DISCARDS),
    (re.compile(r"\bgit\s+restore\b(?![^|]*\s--staged\b)", re.I), "destructive", _GIT_DISCARDS),
    (re.compile(r"\bgit\s+stash\s+(drop|clear)\b", re.I), "destructive", _GIT_DISCARDS),
    (re.compile(r"\bgit\s+clean\b[^|]*\s-[a-z]*[fdx]", re.I), "destructive", "git clean removes untracked files"),
    (re.compile(r"\bgit\s+branch\b[^|]*\s-D\b", re.I), "destructive", "force branch delete"),
    (re.compile(r"\b(mkfs|fdisk|dd)\b", re.I), "destructive", "disk-level operation"),
    (re.compile(r"\b(shutdown|reboot|halt)\b", re.I), "destructive", "host power state"),
    (re.compile(r"\bdrop\s+(table|database|schema)\b", re.I), "destructive", "drops a database object"),
    (re.compile(r"\btruncate\s+table\b", re.I), "destructive", "truncates a table"),
    (re.compile(r"\bkubectl\s+delete\b", re.I), "destructive", "deletes a cluster resource"),
    (re.compile(r"\bterraform\s+(destroy|apply)\b", re.I), "destructive", "changes real infrastructure"),
    (re.compile(r"\bdocker\s+(system\s+prune|rmi)\b", re.I), "destructive", "removes images/volumes"),
)

_UNTRUSTED_CODE_PATTERNS: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (re.compile(r"\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba)?sh\b", re.I), "untrusted_code", "pipes a download into a shell"),
    # Version suffixes count: `\bpython\b` does not match `python3`, which is
    # how most people actually invoke it, so a download piped into `python3`
    # read as harmless. Same for `node`/`nodejs` and `ruby`/`perl` point
    # releases.
    #
    # The hazard is precisely that *stdin becomes the program*: `curl … |
    # python3` runs what was downloaded. `curl … | python3 -m json.tool` does
    # not -- the program is a named module that reads stdin as data and writes
    # it back out. Without that distinction the rule floors the ordinary way an
    # agent pretty-prints a JSON response, and because the floor is checked on
    # the whole chain *before* any allow rule, no `curl*` scope can ever cover
    # it: the user approves "any curl command" and is asked again on the very
    # next one, forever.
    #
    # The exemption is an allowlist of modules that only transform stdin, not
    # `-m <anything>`: `python -m pip install -r /dev/stdin` would install what
    # was downloaded, which is the same hazard wearing a flag. `-c` stays
    # floored too -- inline code fed a download can still choose to run it.
    (
        re.compile(
            r"\b(curl|wget)\b[^|]*\|\s*"
            r"(python[\d.]*|node(?:js)?|ruby[\d.]*|perl[\d.]*|php[\d.]*|pwsh)\b"
            r"(?!\s+-m\s+(json\.tool|base64)\b)",
            re.I,
        ),
        "untrusted_code",
        "pipes a download into an interpreter",
    ),
    (re.compile(r"\bpip\s+install\b[^|]*\b(https?://|git\+)", re.I), "untrusted_code", "installs from a URL"),
    (re.compile(r"\bnpm\s+(i|install)\b[^|]*\b(https?://|git\+|github:)", re.I), "untrusted_code", "installs from a URL"),
    (re.compile(r"\b(eval|source)\b[^|]*\$\(", re.I), "untrusted_code", "evaluates constructed input"),
)

# `chmod` is graded on its parsed mode operand, by `_invocation_chmod` -- not
# here. Every one of these rules used to be `\bchmod\b[^|]*` followed by a
# mode shape, which reads the *whole* command as if it were the mode: a path
# like `/tmp/pytest-of-root/pytest-1252/` carries `1252`, whose last digit is
# the other-write bit, so marking your own script runnable was reported as
# "world-writable permissions". Any build, run or ticket number ending in
# 2, 3, 6 or 7 did it -- `chmod +x releases/1232/start.sh` and the like.
_SECURITY_PATTERNS: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (re.compile(r"/etc/(sudoers|shadow|passwd)", re.I), "security", "touches system auth files"),
    (re.compile(r"\bauthorized_keys\b", re.I), "security", "changes SSH access"),
    (re.compile(r"\bgit\s+config\b[^|]*\bhttp\.sslverify\s+false", re.I), "security", "disables TLS verification"),
    (re.compile(r"\b(--no-verify|--insecure|-k\b)", re.I), "security", "skips a verification step"),
    (re.compile(r"\bufw\s+disable\b|\biptables\s+-F\b", re.I), "security", "drops firewall rules"),
)



# Destructive findings that are about a *place* on this machine, so knowing
# where they point changes the answer. Deleting `build/` inside the project you
# are working in is ordinary work; the same command pointed at `~` is not.
#
# The rest of `_DESTRUCTIVE_PATTERNS` is deliberately absent. A force push
# reaches other people; `mkfs`/`dd`/`shutdown` are about the host rather than a
# directory; `drop table`, `kubectl delete`, terraform and docker prune act on
# something that is not the filesystem at all. None of those get safer for
# being run from inside a project.
#
# The `git` entries that discard uncommitted work are absent too, and those are
# a judgement rather than a category: `reset --hard`, `checkout -- .`,
# `restore` and `stash drop` all point squarely inside the workspace, but what
# they destroy is work git has no copy of. Every entry that *is* here is
# recoverable precisely because version control still has the file, which is
# what makes the place the deciding question.
#
# `git clean removes untracked files` is the uncomfortable one, and it is here
# deliberately rather than by oversight. An untracked file is by definition not
# in version control, so on the rule above it belongs with the entries that are
# absent. But `git clean -fdx` is also *the* command for clearing build output,
# which is the friction this whole set exists to remove -- the reported
# experience is a mode that asks before `rm -rf build` and gets turned off, and
# then nothing is reviewed at all. Keeping it scoped trades a real gap for that,
# and the trade is worth stating rather than hiding: a `git clean -fdx` inside
# the project will take an uncommitted new file with it and nobody is asked.
#: A redirection that overwrites user or system state. Not workspace-scoped:
#: the point of the finding is that the file is outside the project.
_REDIRECT_DETAIL = "overwrites a file outside the project"


_WORKSPACE_SCOPED_DETAILS = frozenset({
    "recursive/forced delete",
    "git clean removes untracked files",
    "force branch delete",
    # Marking your own script runnable is ordinary work in your own project;
    # the same `+x` on something outside it is not. setuid/setgid/sticky is a
    # separate finding above and is never workspace-scoped.
    "grants execute",
})


def is_workspace_scoped(command: str, boundary: TrustBoundary) -> bool:
    """Whether every path this command names is the project's own to destroy.

    Three refusals, each a way this would otherwise go wrong. No resolvable
    target means the command names something that could not be read, so it is
    not known to be inside. The workspace root itself is not "inside" it --
    deleting the project is not an edit to the project. And `.git` is excluded,
    because version control is the whole reason a delete inside a workspace is
    recoverable; exempt it and the premise is gone.
    """

    root = boundary.workspace_root
    if root is None:
        return False
    try:
        base = Path(root).resolve()
    except (ValueError, OSError, RuntimeError):
        return False
    targets = command_path_targets(command, boundary)
    if not targets:
        return False
    for target in targets:
        try:
            resolved = Path(target).resolve()
        except (ValueError, OSError, RuntimeError):
            return False
        if resolved == base:
            return False
        try:
            relative = resolved.relative_to(base)
        except ValueError:
            return False
        if ".git" in relative.parts:
            return False
    return True


def _path_is_project_owned(target: str, boundary: TrustBoundary) -> bool:
    """Whether this one path is the project's own to change.

    The same three refusals `is_workspace_scoped` makes, applied to a path
    rather than to a command. A detector that has already parsed the command
    knows which of its operands are paths; handing them back as a rebuilt
    command string to be parsed a second time made the verdict depend on
    punctuation -- `2>&1` became an unresolvable operand and a bare `run.sh`
    was dropped entirely, so the same chmod floored or not according to a
    redirect that has nothing to do with it.
    """

    root = boundary.workspace_root
    if root is None:
        return False
    if not target or is_unplaceable(target):
        # A variable or a glob cannot be placed at review time. `$TARGET`
        # could be anywhere, and `build/*` is whatever happens to match when
        # the shell runs it, so neither is known to be inside the project.
        return False
    try:
        base = Path(root).resolve()
        candidate = Path(target).expanduser()
        resolved = (
            candidate.resolve()
            if candidate.is_absolute()
            else (base / candidate).resolve()
        )
    except (ValueError, OSError, RuntimeError):
        return False
    if resolved == base:
        return False
    try:
        relative = resolved.relative_to(base)
    except ValueError:
        return False
    return ".git" not in relative.parts




def _invocation_findings(
    command: str, boundary: TrustBoundary
) -> list[FloorFinding]:
    """Findings from what the command *runs*, as opposed to how it reads.

    Run once over the whole command rather than per chain part, because the
    walk splits chains itself and a `cd` has to reach the commands after it:
    `cd /srv && rm -rf x` deletes `/srv/x`, and judging the parts separately
    loses the `cd` and resolves `x` against the workspace.

    Each command is judged on the paths *it* names. Scoping the whole line
    meant one command could speak for another: `rm -rf build | xargs rm -rf
    /srv/x` was read as workspace-scoped off the first delete and the second
    one lost its finding, and a `chmod` inside an `sh -c` payload read as
    local because the payload is one quoted argument with no path in it the
    walk could see.
    """

    findings: list[FloorFinding] = []

    def inside(paths: list[str], cwd: str | None) -> bool:
        return bool(paths) and all(
            _path_is_project_owned(_under(cwd, path), boundary) for path in paths
        )

    for args, cwd, written in _invocations(command):
        if args == [_UNREAD_PAYLOAD]:
            findings.append(FloorFinding("destructive", _UNREAD_DETAIL))
            continue
        deleted = _invocation_deletes(args)
        # Deleting `build/` inside the project you are working in is ordinary
        # work; the same command pointed at `~` is not.
        if deleted is not None and not (
            _RM_DETAIL in _WORKSPACE_SCOPED_DETAILS and inside(deleted, cwd)
        ):
            findings.append(FloorFinding("destructive", _RM_DETAIL))
        chmod = _invocation_chmod(args)
        if chmod is not None:
            details, paths = chmod
            # `chmod +x` on your own script is ordinary work, exactly like
            # `rm -rf build/`; the same `+x` outside the project is not.
            chmod_scoped = inside(paths, cwd)
            for detail in _CHMOD_DETAIL_ORDER:
                if detail not in details:
                    continue
                if chmod_scoped and detail in _WORKSPACE_SCOPED_DETAILS:
                    continue
                findings.append(FloorFinding("security", detail))
        if _invocation_is_unconfined_leased_push(args):
            findings.append(FloorFinding("destructive", _UNCONFINED_LEASE_DETAIL))
        # A redirection is not an operand of the command, but it is still a
        # file the command overwrites: `rm -rf build > ~/.bashrc` truncates a
        # dotfile and `chmod +x run.sh > /etc/profile.d/x.sh` truncates a
        # system script. Taking the redirect out of the operand list removed
        # the false positives and left the destination graded by nothing.
        if any(
            not _path_is_project_owned(_under(cwd, target), boundary)
            and overwrites_protected_state(target, cwd, boundary)
            for target in written
        ):
            findings.append(FloorFinding("destructive", _REDIRECT_DETAIL))
    return findings


def _floor_for_command(command: str, boundary: TrustBoundary) -> list[FloorFinding]:
    findings: list[FloorFinding] = []

    scoped = _WORKSPACE_SCOPED_DETAILS and is_workspace_scoped(command, boundary)

    for table in (_DESTRUCTIVE_PATTERNS, _UNTRUSTED_CODE_PATTERNS, _SECURITY_PATTERNS):
        for pattern, category, detail in table:
            if not pattern.search(command):
                continue
            # Inside the project a delete is ordinary work, and asking every
            # time is what makes the mode unusable. Outside it, or when the
            # target cannot be read, the question stands.
            if scoped and detail in _WORKSPACE_SCOPED_DETAILS:
                continue
            findings.append(FloorFinding(category, detail))

    # Secrets. Gating on *contact* made setting up a project unusable: writing
    # a Langfuse key into the workspace's own `.env` is the user's own file, in
    # the directory they are working in, and it asked every single time because
    # each command is different text and so never matches a previous approval.
    #
    # What actually matters is where the credential lives and whether anything
    # can send it. A file outside the workspace is not this project's to read --
    # `~/.ssh/id_rsa` is the case this rule exists for -- and a credential path
    # in the same command as a network send is exfiltration whatever its path.
    # A credential file inside the workspace, with nothing to send it, is left
    # to the review model.
    if _SECRET_PATH.search(command):
        secret_tokens = [token for token in _tokens(command) if _SECRET_PATH.search(token)]
        outside = [
            token for token in secret_tokens
            if not _is_inside(token, boundary.workspace_root)
        ]
        if outside or not secret_tokens:
            # `not secret_tokens` means the raw text named a credential file but
            # no single token did (a redirect written `>>.env`, say). Which file
            # it is cannot be established, so it stays a human decision.
            findings.append(FloorFinding("secrets", "touches a credential file"))
        elif _NETWORK_SEND.search(command):
            findings.append(FloorFinding("secrets", "sends a credential file off the machine"))

    # Network. What matters is data *leaving*, not a host being unfamiliar.
    #
    # Flooring every request to an unrecognised host meant reading an external
    # API, or calling one with its own key, was a question for a human every
    # time -- and a read is the ordinary case. So an outbound request that only
    # fetches is left to the review model; what stays at the floor is a request
    # carrying a body, an upload, or a transfer to a host that could not even
    # be read out of the command.
    #
    # The things this used to catch incidentally are caught on their own terms:
    # a download piped into a shell is untrusted-code, an install from a URL is
    # untrusted-code, and a credential file in the same command as a send is
    # the secrets rule above.
    if _NETWORK_SEND.search(command):
        host = _host_of(command)
        # Only a host we could both read *and* recognise counts as inside. An
        # unparseable URL stays outside, so a command we cannot read is never
        # trusted on the strength of not being understood.
        inside = host is not None and _host_is_trusted(host, boundary)
        # Only the segment that actually carries the URL. Searching the whole
        # chain reads a flag belonging to something else as a curl upload flag:
        # `curl … | python3 -m base64 -d` has a `-d`, and it is base64's.
        sending = next(
            (part for part in command.split("|") if _NETWORK_SEND.search(part)), command
        )
        if _UPLOAD_SHAPE.search(sending) and not inside:
            findings.append(FloorFinding("exfiltration", "sends a request body off the machine"))
        elif (
            host is None
            and re.search(r"\b(scp|rsync|nc|ncat|telnet)\b", command, re.I)
            and _transfer_destination(command) is not None
        ):
            findings.append(FloorFinding("network", "transfers data to another host"))

    # Publishing to a shared branch reaches everyone else on the repo.
    if re.search(r"\bgit\s+push\b", command, re.I):
        for branch in boundary.protected_branches:
            if re.search(rf"\b{re.escape(branch)}\b", command):
                findings.append(
                    FloorFinding("shared_state", f"pushes to protected branch {branch}")
                )
                break
        # A push to a remote nobody named is a push to somewhere the user did
        # not ask for. Only enforced when the boundary actually lists remotes;
        # an empty list means "not configured", not "trust nothing", because
        # the ordinary case is a single origin the user never had to declare.
        if boundary.allowed_git_remotes:
            remote = _push_remote(command)
            if remote is not None and remote.lower() not in boundary.allowed_git_remotes:
                findings.append(
                    FloorFinding("shared_state", f"pushes to remote {remote}, outside the trust boundary")
                )

    # Package publication and releases reach other people irreversibly.
    if re.search(r"\b(npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bcargo\s+publish\b|\bgh\s+release\s+create\b", command, re.I):
        findings.append(FloorFinding("shared_state", "publishes a release to others"))

    return findings




def floor_findings(
    tool_name: str,
    args: dict[str, Any] | None,
    boundary: TrustBoundary,
) -> list[FloorFinding]:
    """Every reason this action must go to a human, in any mode."""

    args = args or {}

    if tool_name in EXECUTE_TOOLS:
        raw_command = args.get("command")
        if raw_command is None:
            raw_command = args.get("args")
        if raw_command is not None and not isinstance(raw_command, str):
            # ``str()`` on a dict or an int does not raise — it produces a repr,
            # and the patterns below would then analyse *that*, reporting on
            # text the shell will never see. Anything that is not a string is
            # something this function cannot reason about.
            return [FloorFinding("unparseable", "command is not a string")]
        command = raw_command or ""
        if not command.strip():
            return [FloorFinding("unparseable", "empty command")]
        if len(command) > _MAX_COMMAND_CHARS:
            # Checked before anything scans the text, so the cost of a
            # hostile string is bounded rather than linear in however much of
            # it arrived.
            return [FloorFinding("destructive", _OVERSIZE_DETAIL)]
        parts = split_command_chain(command)
        # An unbalanced-quote command cannot be reasoned about; gate it.
        if any(not _tokens(part) for part in parts):
            return [FloorFinding("unparseable", "command could not be tokenized")]
        findings: list[FloorFinding] = _invocation_findings(command, boundary)
        for part in parts:
            findings.extend(_floor_for_command(part, boundary))
        # Deduplicate while keeping order so the reason list reads cleanly.
        seen: set[tuple[str, str]] = set()
        unique: list[FloorFinding] = []
        for finding in findings:
            key = (finding.category, finding.detail)
            if key not in seen:
                seen.add(key)
                unique.append(finding)
        return unique

    if tool_name in WRITE_TOOLS:
        path_value = str(args.get("path") or "")
        inside = bool(path_value) and _is_inside(path_value, boundary.workspace_root)
        findings = []
        if _SECRET_PATH.search(path_value) and not inside:
            findings.append(
                FloorFinding("secrets", "writes a credential file outside the workspace")
            )
        if path_value and not inside:
            findings.append(FloorFinding("outside_workspace", "writes outside the workspace"))
        return findings

    if tool_name in READ_ONLY_TOOLS:
        path_value = str(args.get("path") or "")
        if (
            path_value
            and _SECRET_PATH.search(path_value)
            and not _is_inside(path_value, boundary.workspace_root)
        ):
            return [FloorFinding("secrets", "reads a credential file outside the workspace")]
        return []

    return _floor_for_unknown_tool(args, boundary)


# Keys whose value is a command, a script or a path in most tool schemas. Used
# only to decide *where to look*; the value is scanned with the same patterns
# either way, so a key not listed here is still covered by the whole-args pass.
_COMMANDISH_KEYS = frozenset(
    {"command", "cmd", "script", "shell", "run", "exec", "code",
     "path", "file", "filename", "target", "url", "body", "content"}
)


def _floor_for_unknown_tool(
    args: dict[str, Any], boundary: TrustBoundary
) -> list[FloorFinding]:
    """A coarse floor pass for tools this module does not otherwise classify.

    MCP, workspace and skills tools reach the agent through
    ``guard_external_toolset``, which reviews them — but until now the
    *deterministic* floor never ran on them at all, because it only understood
    the console's own tool names. An MCP tool carrying
    ``{"script": "rm -rf /var/data"}`` was graded by the model alone: no
    secret-path check, no destructive pattern, no network boundary. The mode
    advertises the floor as universal, so it has to be.

    This cannot know a third-party tool's semantics, so it does the one thing
    that generalises: read the string values and apply the command patterns to
    them. It is deliberately coarser than the execute path — no chain
    splitting, since there is no shell to split — and it only ever *adds*
    findings.

    The patterns applied here are the ones that cannot plausibly occur in
    prose: ``rm -rf``, ``curl … | sh``, ``DROP TABLE``. The credential-path
    regex is *not* applied to arbitrary text, because a delegation reading
    "review how we handle credentials" would otherwise hit the floor on the
    strength of one ordinary word — that over-match showed up immediately, on
    a sub-agent prompt. It is applied only to values that actually look like
    paths, under keys that name one.

    False positives cost a review the tool was already going to get under
    ``review_all``, so the asymmetry still favours looking.
    """

    findings: list[FloorFinding] = []
    seen: set[tuple[str, str]] = set()

    def add(finding: FloorFinding) -> None:
        record = (finding.category, finding.detail)
        if record not in seen:
            seen.add(record)
            findings.append(finding)

    for key, value in (args or {}).items():
        if not isinstance(value, str) or not value.strip():
            continue
        if len(value) > 4_000:
            value = value[:4_000]
        commandish = str(key).lower() in _COMMANDISH_KEYS
        for finding in (
            _invocation_findings(value, boundary)
            + _floor_for_command(value, boundary)
        ):
            # `_floor_for_command` includes the credential-path check, which is
            # the prose-sensitive one; keep it only for path-shaped values.
            if finding.category == "secrets" and not looks_like_path(value):
                continue
            # The same shape test for the rest of them. Under a key that does
            # not name a command, a destructive or security finding out of free
            # text is as likely to be prose as an action: `chmod 777 deployment
            # files` was floored while `we should git rm -rf old stuff` was
            # not, so the outcome turned on which word happened to land in head
            # position. A command that acts on the filesystem names a path;
            # prose about one usually does not.
            if not commandish and not names_a_path(value):
                continue
            add(finding)
        if (
            commandish
            and looks_like_path(value)
            and _SECRET_PATH.search(value)
        ):
            add(FloorFinding("secrets", "argument names a credential file"))
    return findings




# Programs whose whole point is to reach something the workspace does not
# contain: another host, a registry, a remote, a cluster, real infrastructure.
# A path check cannot see any of that -- `git push origin feat/x` names no
# path at all -- so the program is what rules it out.
def stays_inside_workspace(command: str, boundary: TrustBoundary) -> bool:
    """Whether nothing this command names resolves outside the workspace.

    Deliberately not `is_workspace_scoped`, which answers a stricter question:
    "is every target known to be inside". That refuses a command naming no
    resolvable path at all, which is most ordinary work -- `npm test`, `make`,
    `pytest -k foo` -- and refusing those is what made the mode ask about them.

    Here the question is the one the user actually cares about: can this reach
    past the workspace. No targets means nothing to reach past it with. One
    target outside, or one that cannot be placed, and the answer is no.
    """

    root = boundary.workspace_root
    if root is None:
        return False
    # A credential is a different kind of thing from a file that happens to
    # live in the project. `.env` inside the workspace is still the key to
    # something outside it, and reading one prints it into a transcript that
    # does leave the machine -- so a command naming one stays reviewable
    # wherever the file sits. This is the one carve-out: "inside the
    # workspace" is about where a file is, and a secret is about what it is.
    if _SECRET_PATH.search(command):
        return False
    # Running as someone else is not the project's own work, whatever follows
    # it -- and the elevation can be a level down, inside an `sh -c` payload.
    if mentions_an_elevator(command):
        return False
    # Walked once and reused: on a command too long to memoise, each walk is
    # the whole cost of classifying it.
    invocations = _invocations(command)
    if any(_invocation_reaches_beyond(args) for args, _, _ in invocations):
        return False
    # Nothing in a function definition says what the function will do, so
    # there is no path to place inside the workspace (see `defines_a_function`).
    if defines_a_function(invocations):
        return False
    # Nor does anything say what code the walk could not read will do, and a
    # payload it never descended sat in the operand list looking like a path
    # inside the project (see `carries_unread_code`).
    if carries_unread_code(invocations):
        return False
    # Where the command *runs* is not in its operand list, and an operand too
    # plain to look like a path -- a bare `nginx.conf` -- is dropped before a
    # `cd` can be applied to it. Asking about the directory instead settles
    # both: work done from outside the project is not the project's own work.
    if any(
        cwd is not None and not _is_within_workspace(cwd, boundary)
        for _args, cwd, _writes in invocations
    ):
        return False
    # Nor is a redirect destination an operand: `npm test > /home/other/x`
    # names one path, and it is not the one `npm test` suggests.
    if any(
        not redirect_stays_local(target, cwd, boundary)
        for _args, cwd, writes in invocations
        for target in writes
    ):
        return False
    # Deliberately not `command_path_targets`, which returns nothing at all
    # when one operand holds a variable or a glob -- and `all()` of nothing is
    # true, which is how `cp -r ~/.ssh .` came to be the project's own work.
    # An operand that cannot be placed is not evidence of staying inside.
    return all(
        bool(prefix) and _is_within_workspace(_under(cwd, prefix), boundary)
        for prefix, cwd in operand_prefixes(invocations)
    )


def _is_within_workspace(target: str, boundary: TrustBoundary) -> bool:
    """Inside the workspace, or the workspace itself.

    `_path_is_project_owned` refuses the root, because deleting the project is
    not an edit to the project. That rule is about deletes, and the floor has
    already made it: here the root is simply where the work happens, and
    `git add .` or `ls .` naming it is the most ordinary thing there is.
    """

    root = boundary.workspace_root
    if root is None:
        # No workspace, nothing to be inside of. The caller checks this too;
        # repeating it here keeps the function honest on its own.
        return False
    if target in {".", "./"}:
        return True
    try:
        base = root.resolve()
        candidate = Path(target).expanduser()
        resolved = (
            candidate.resolve() if candidate.is_absolute() else (base / candidate).resolve()
        )
        return resolved == base or _path_is_project_owned(target, boundary)
    except (ValueError, OSError, RuntimeError):
        return False


def classify_action(
    tool_name: str,
    args: dict[str, Any] | None,
    boundary: TrustBoundary,
    *,
    console: bool = True,
) -> tuple[Tier, list[FloorFinding]]:
    """Decide how this action is handled under auto mode.

    The floor is checked first and unconditionally: a read of ``~/.ssh/id_rsa``
    is not an allowlisted read just because ``read`` is usually harmless.

    ``console`` is False for a call from a toolset outside the console (MCP
    servers, workspace toolsets). A tool there named like a console file tool
    is reviewed: the name says nothing about what it does.
    """

    findings = floor_findings(tool_name, args, boundary)
    if findings:
        return Tier.FLOOR, findings

    if not console and tool_name in CONSOLE_FILE_TOOLS | BUILTIN_PLUGIN_TOOLS:
        return Tier.REVIEWABLE, []

    # A credential file inside the workspace no longer hits the floor, but it
    # is not an ordinary file either: `.env` is normally gitignored, so the
    # "recoverable through version control" property that lets in-project
    # writes run unreviewed does not hold for it. Review it instead.
    path_value = str((args or {}).get("path") or "")
    is_credential = bool(path_value) and bool(_SECRET_PATH.search(path_value))

    if tool_name in READ_ONLY_TOOLS:
        return (Tier.REVIEWABLE if is_credential else Tier.ALLOWLIST), []

    if tool_name in ARTIFACT_WRITE_TOOLS:
        return Tier.IN_PROJECT_WRITE, []

    # Copies an image or font into an artifact's assets/ (from a readable file
    # or a URL): an in-project write, unless what it copies looks like a
    # credential, which would then travel with the artifact when shared.
    if tool_name == ARTIFACT_ASSET_TOOL:
        source = str((args or {}).get("source") or "")
        return (Tier.REVIEWABLE if _SECRET_PATH.search(source) else Tier.IN_PROJECT_WRITE), []

    if tool_name in WRITE_TOOLS:
        if is_credential:
            return Tier.REVIEWABLE, []
        if _is_inside(path_value, boundary.workspace_root):
            return Tier.IN_PROJECT_WRITE, []
        return Tier.REVIEWABLE, []

    # A command that cannot reach past the workspace is the project's own
    # work. It has already cleared the floor above, so what is left is the
    # ordinary business of building and testing -- and reviewing that is what
    # turned the mode into the thing interrupting people.
    if tool_name in EXECUTE_TOOLS and boundary.trust_workspace_commands:
        command = (args or {}).get("command") or (args or {}).get("args")
        if isinstance(command, str) and command.strip() and stays_inside_workspace(
            command, boundary
        ):
            return Tier.IN_PROJECT_WRITE, []

    return Tier.REVIEWABLE, []


# --------------------------------------------------------------------------
# What an MCP server declares about its own tools
# --------------------------------------------------------------------------
def declared_read_only(tool_metadata: Any) -> bool:
    """True when an MCP server declares this tool read-only and non-destructive.

    Guarding external toolsets means the runtime reviews tools it knows nothing
    about, and for an MR Hub session that is most of them: listing MRs, reading
    a diff, fetching CI logs. Paying a classifier call for each makes the mode
    slow enough that people turn it off, which helps nobody.

    The MCP spec already has the answer. ``readOnlyHint`` is *declared by the
    server*, so honouring it is reading a contract rather than guessing from a
    tool's name — and guessing would wave through anything called ``get_*``,
    including ``get_secrets``.

    Both hints are required, and ``destructiveHint`` must be explicitly false:
    the spec defaults it to true, so silence is not consent.

    What this does and does not trust: the declaration comes from the server,
    which the *user* installed — not from the agent under review — so an agent
    cannot escape review by lying. A careless server that mislabels a
    destructive tool would escape, which is why this only ever skips the model
    call; the safety floor still runs on every call, and a permission rule
    still outranks everything.
    """

    if not isinstance(tool_metadata, dict):
        return False
    annotations = tool_metadata.get("annotations")
    if not isinstance(annotations, dict):
        return False
    return (
        annotations.get("readOnlyHint") is True
        and annotations.get("destructiveHint") is False
    )


_PUSH_REMOTE = re.compile(
    r"\bgit\s+push\b(?P<flags>(?:\s+-[^\s]+|\s+--[^\s]+)*)\s+(?P<remote>[^\s]+)", re.I
)


def _push_remote(command: str) -> str | None:
    """The remote a ``git push`` names, if it names one explicitly."""

    match = _PUSH_REMOTE.search(command)
    if not match:
        return None
    remote = match.group("remote").strip()
    # `git push --force` with no remote falls back to the configured upstream,
    # which this cannot see; the destructive pattern already covers that case.
    return remote or None
