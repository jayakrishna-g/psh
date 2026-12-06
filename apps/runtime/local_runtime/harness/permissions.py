"""``.cairnly/permissions.json`` rule loader + evaluator.

Each rule has a tool name (or ``*``), a glob ``pattern`` matched against a
canonical target, and an action (``allow`` / ``ask`` / ``deny``). Rules are
tried in order (project first, then global); first match wins. If nothing
matches, per-tool defaults apply. ``execute`` has one extra step: commands
that pass Cairnly's safecmd-backed read-only profile auto-run; commands outside
that profile ask in edit mode and are denied in read-only contexts.

Patterns use Python ``fnmatch`` semantics where ``*`` matches any run of
characters including path separators — so ``src/*.py`` matches
``src/app.py`` *and* ``src/pkg/app.py``, and ``git *`` matches any git
command. If you need strict path-component matching (opencode-style
``**`` vs ``*``), refine the pattern by hand — e.g. ``src/[^/]*.py``.

Canonical targets per tool:

- ``write`` / ``edit`` / ``read`` / ``glob`` / ``grep`` / ``ls`` (rules may
  still name ``write_file``, ``edit_file`` or ``read_file``)
    → ``args["path"]`` (or ``""`` if missing)
- ``execute``
    → ``args["command"]``
- everything else
    → the tool name itself

File format (JSON)::

    {
      "rules": [
        {"tool": "execute", "pattern": "git status*", "action": "allow"},
        {"tool": "write", "pattern": "**/*.md", "action": "allow"},
        {"tool": "execute", "pattern": "rm -rf *", "action": "deny"}
      ],
      "execute_policy": {
        "add_cmds": ["my-tool inspect"],
        "rm_cmds": ["npm audit"],
        "add_dests": ["/tmp"],
        "rm_dests": ["/dev/null"]
      }
    }

Project file lives at ``<workspace>/.cairnly/permissions.json``; global at
``~/.cairnly/permissions.json``. Missing files are fine — the evaluator falls
back to sensible defaults.
"""

from __future__ import annotations

import fnmatch
import json
import logging
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from local_runtime.harness.execute_policy import (
    ExecutePolicyConfig,
    ExecuteScope,
    analyze_execute_command,
    load_execute_policy_config,
    normalize_workspace_root,
    validate_read_only_command,
)
from local_runtime.harness.tool_names import canonical_tool_name

PermissionAction = Literal["allow", "ask", "deny"]

# Tools that run an arbitrary shell command and so must go through the same
# execute policy (safecmd read-only validation + rules + approval). They share
# one command-permission namespace, so a single ``.cairnly/permissions.json`` rule
# governs both a foreground ``execute`` and a background ``run_in_background``.
EXECUTE_LIKE_TOOLS = frozenset({"execute", "run_in_background"})

_DEFAULT_ACTION_BY_TOOL: dict[str, PermissionAction] = {
    "write": "ask",
    "edit": "ask",
    "execute": "ask",
    "run_in_background": "ask",
    # Reads/listings/searches default to allow.
    "read": "allow",
    "ls": "allow",
    "glob": "allow",
    "grep": "allow",
    # Reading/listing/stopping your own background jobs is safe.
    "read_output": "allow",
    "kill_shell": "allow",
    "list_shells": "allow",
    "list_tasks": "allow",
    "task_listen": "allow",
    "task_listeners": "allow",
    # Todos never require approval.
    "read_todos": "allow",
    "write_todos": "allow",
}
_FALLBACK_ACTION: PermissionAction = "allow"

# Hardcoded deny rules applied on top of project + global files. These are
# the "absolutely not" patterns — things even ``dangerous-edit`` mode should
# refuse. Callers can still override by editing ``.cairnly/permissions.json``
# (project rules win by position) but the defaults protect against typos.
_HARDCODED_DENY: list[PermissionRule] = []

# Target-key selection is keyed by tool name for predictability.
_TARGET_ARG_BY_TOOL: dict[str, str] = {
    "write": "path",
    "edit": "path",
    "read": "path",
    "ls": "path",
    "glob": "pattern",
    "grep": "pattern",
    "execute": "command",
    "run_in_background": "command",
}

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class PermissionRule:
    """A single permission rule.

    ``tool`` is a literal tool name or ``*`` for "any tool".
    ``pattern`` uses fnmatch globbing over the canonical target string.
    """

    tool: str
    pattern: str
    action: PermissionAction

    def matches(self, tool_name: str, target: str) -> bool:
        if self.tool != "*" and canonical_tool_name(self.tool) != canonical_tool_name(tool_name):
            return False
        return fnmatch.fnmatchcase(target, self.pattern)


def canonical_target(tool_name: str, args: dict[str, Any] | None) -> str:
    """Build the string we fnmatch rules against for ``tool_name``."""
    tool_name = canonical_tool_name(tool_name)
    args = args or {}
    arg_key = _TARGET_ARG_BY_TOOL.get(tool_name)
    if arg_key is None:
        return tool_name
    value = args.get(arg_key)
    return str(value) if value is not None else ""


_PATH_SCOPE_TOOLS = frozenset(
    {"write", "edit", "read", "ls"}
)

# A leading ``cd <dir> &&`` / ``cd <dir>;`` segment. Used only to derive a
# readable *label* prefix for the execute scope option; matching safety no
# longer depends on this regex (see ``_matching_execute_rule``).
_LEADING_CD_SEGMENT = re.compile(
    r"^\s*cd\s+(?:'[^']*'|\"[^\"]*\"|[^\s;&|<>$`(){}]+)\s*(?:&&|;)\s*"
)

_FNMATCH_METACHARS = frozenset("*?[")

# Banner / no-op commands agents prepend when labeling multi-step shell probes.
# Sticky ``Allow for this project`` must not key off these (``echo "===*"``).
_BENIGN_EXECUTE_COMMANDS = frozenset({"echo", "true", "false", ":", "printf"})
# Read-only pipe sinks commonly chained after ``git diff`` / ``rg`` / etc.
_SAFE_PIPE_SINKS = frozenset(
    {
        "head",
        "tail",
        "wc",
        "cat",
        "less",
        "more",
        "sort",
        "uniq",
        "grep",
        "rg",
        "cut",
        "tr",
        "awk",
        "sed",
        "column",
    }
)


def _subcommand_base(subcommand: str) -> str:
    toks = subcommand.split()
    return toks[0] if toks else ""


def _subcommand_for_pattern_match(subcommand: str) -> tuple[str, ...]:
    """Variants of ``subcommand`` to try against an allow pattern.

    Agents often invoke ``/usr/bin/npm`` / ``./node_modules/.bin/eslint``;
    sticky ``npm*`` / ``eslint*`` should still cover those.
    """
    out: list[str] = [subcommand]
    toks = subcommand.split()
    if toks and ("/" in toks[0] or "\\" in toks[0]):
        baseless = " ".join([os.path.basename(toks[0]), *toks[1:]])
        if baseless != subcommand:
            out.append(baseless)
    return tuple(out)


def _floor_clean(subcommand: str, workspace_root: Any) -> bool:
    """Whether the safety floor has nothing to say about this one command.

    Imported inside the function rather than at module scope: the floor lives
    in ``auto_review.policy``, which imports this module, so a top-level import
    would be a cycle. Any failure to answer counts as *not* clean, so a broken
    import can only make this rule stricter, never looser.
    """

    try:
        from local_runtime.harness.auto_review.policy import (
            TrustBoundary,
            floor_findings,
        )

        boundary = TrustBoundary(workspace_root=workspace_root)
        return not floor_findings("execute", {"command": subcommand}, boundary)
    except Exception:
        return False


def _fnmatch_execute_command(command: str, pattern: str) -> bool:
    if fnmatch.fnmatchcase(command, pattern):
        return True
    for variant in _subcommand_for_pattern_match(command):
        if variant != command and fnmatch.fnmatchcase(variant, pattern):
            return True
    return False


def _is_binary_family_pattern(pattern: str) -> bool:
    """True for sticky scopes like ``npm*`` / ``git*`` (not ``git status*``)."""
    if not pattern.endswith("*") or pattern == "*":
        return False
    body = pattern[:-1]
    return bool(body) and all(ch not in body for ch in (" ", "*", "?", "["))


def _is_benign_execute_subcommand(subcommand: str) -> bool:
    return _subcommand_base(subcommand) in _BENIGN_EXECUTE_COMMANDS


def _is_safe_pipe_sink(subcommand: str) -> bool:
    base = _subcommand_base(subcommand)
    if base not in _SAFE_PIPE_SINKS:
        return False
    toks = subcommand.split()
    # ``sed -i`` rewrites files — never treat as a read-only sink.
    if base == "sed" and any(t == "-i" or t.startswith("-i") for t in toks[1:]):
        return False
    return True


def _is_substantive_execute_subcommand(subcommand: str) -> bool:
    base = _subcommand_base(subcommand)
    if not base or base == "cd":
        return False
    # Basename for path-qualified binaries (``/usr/bin/true``).
    if os.path.basename(base) in _BENIGN_EXECUTE_COMMANDS:
        return False
    if _is_benign_execute_subcommand(subcommand) or _is_safe_pipe_sink(subcommand):
        return False
    return True


def strip_leading_cd(command: str) -> str:
    """Drop leading ``cd <dir> &&`` / ``cd <dir>;`` segments from a command.

    ``cd /ws && git status`` is semantically "git status, run in /ws" — the
    interesting part for a scope label is what runs after the ``cd``. Only
    simple literal directories are stripped; if stripping would leave an empty
    command the original is returned unchanged.
    """
    out = command
    while True:
        stripped = _LEADING_CD_SEGMENT.sub("", out, count=1)
        if stripped == out:
            break
        out = stripped
    return out if out.strip() else command


def _escape_glob(literal: str) -> str:
    """Escape fnmatch metacharacters so ``literal`` matches only itself.

    ``PermissionRule.pattern`` is fnmatch-interpreted, so a path like
    ``app/[id]/page.tsx`` would otherwise be read as a character class — failing
    to match itself while matching siblings (``app/i/page.tsx``). Wrapping each
    ``*?[`` in a one-char class (the ``glob.escape`` idiom) makes it literal.
    """
    return "".join(f"[{ch}]" if ch in _FNMATCH_METACHARS else ch for ch in literal)


def _has_glob_metachar(pattern: str) -> bool:
    return any(ch in _FNMATCH_METACHARS for ch in pattern)


def suggest_persist_patterns(
    tool_name: str, args: dict[str, Any] | None
) -> list[dict[str, str]]:
    """Persist-scope choices offered alongside an approval request.

    Each option is ``{"label", "pattern"}``; the pattern uses the same fnmatch
    semantics as ``PermissionRule.pattern`` and always matches the call's
    canonical target (the first option is the exact target). The client sends
    the chosen pattern back via ``ApprovalDecision.pattern``.
    """
    tool_name = canonical_tool_name(tool_name)
    target = canonical_target(tool_name, args)
    if not target:
        return []
    if tool_name in _PATH_SCOPE_TOOLS:
        # Escape metacharacters in literal path segments so the pattern matches
        # exactly the intended path(s) and not fnmatch-class siblings.
        options = [{"label": "This file only", "pattern": _escape_glob(target)}]
        parent = os.path.dirname(target.rstrip("/"))
        if parent and parent not in (".", "/"):
            options.append(
                {
                    "label": f"All files under {parent}/",
                    "pattern": f"{_escape_glob(parent)}/*",
                }
            )
        options.append({"label": "All files", "pattern": "*"})
        return options
    if tool_name in EXECUTE_LIKE_TOOLS:
        # ``run_in_background`` shares the execute command namespace, so offer
        # the same command scopes. Escape the exact command too, so a command
        # containing shell globs (``ls *.py``) persists as a literal and does
        # not over-grant siblings (``ls foo.py``).
        #
        # Order (sticky default first):
        #   1. binary family — ``git*`` / ``npm*`` / ``rg*`` (what "Allow for
        #      this project" means: remember this tool, stop re-asking)
        #   2. two-token prefix — ``git status*`` (narrower, optional)
        #   3. exact command
        # Derive tokens from the substantive subcommand so banner ``echo`` /
        # ``| head`` chains sticky-allow ``git*``, not ``echo "===*"``.
        exact = {"label": "This exact command", "pattern": _escape_glob(target)}
        scope = analyze_execute_command(target)
        substantive = next(
            (sub for sub in scope.subcommands if _is_substantive_execute_subcommand(sub)),
            None,
        )
        toks = (
            substantive.split()
            if substantive is not None
            else strip_leading_cd(target).split()
        )
        options: list[dict[str, str]] = []
        seen: set[str] = set()

        def _add(label: str, pattern: str) -> None:
            if not pattern or pattern in seen or pattern == exact["pattern"]:
                return
            seen.add(pattern)
            options.append({"label": label, "pattern": pattern})

        if toks:
            binary = toks[0]
            _add(f"Any `{binary}` command", f"{_escape_glob(binary)}*")
        if len(toks) >= 2:
            prefix = " ".join(toks[:2])
            # Escape metacharacters in the prefix itself (``mytool *.py`` →
            # ``mytool [*].py*``) so the sticky rule cannot over-grant siblings.
            _add(
                f"Any `{prefix}` command",
                f"{' '.join(_escape_glob(t) for t in toks[:2])}*",
            )
        # The scope the user actually means, for a command whose second token is
        # a flag. ``npx -y langfuse-cli …`` only ever offered ``npx*`` ("any npx
        # package") or ``npx -y*``, which is the same thing wearing a hat — so
        # the only safe pick was the exact command, and the next call with a
        # different --limit asked again. Naming the tool past its flags gives
        # one click that means "stop asking me about langfuse-cli".
        #
        # The wildcard between the two is what lets the rule match the flags
        # that sat there: `npx*langfuse-cli*`. It cannot widen into a second
        # command — an allow rule only ever covers a single command (see
        # ``_allow_rule_covers``), so a chain is still reviewed.
        if len(toks) >= 3 and toks[1].startswith("-"):
            subject = next((t for t in toks[1:] if not t.startswith("-")), None)
            if subject:
                _add(
                    f"Any `{toks[0]} {subject}` command",
                    f"{_escape_glob(toks[0])}*{_escape_glob(subject)}*",
                )
        options.append(exact)
        return options
    return []


def default_persist_pattern(tool_name: str, args: dict[str, Any] | None) -> str | None:
    """Pattern to persist when the client sends ``persist=True`` without a pick.

    Prefers the binary-family wildcard (``git*``, ``npm*``) so "Allow for this
    project" remembers the tool across subcommands/args. Never defaults to bare
    ``*``.
    """
    options = suggest_persist_patterns(tool_name, args)
    if not options:
        return None
    for option in options:
        pattern = option["pattern"]
        if pattern.endswith("*") and pattern != "*":
            return pattern
    return options[0]["pattern"]


@dataclass
class PermissionEvaluator:
    """Stack of rules (project + global) plus per-tool defaults."""

    rules: list[PermissionRule]
    """Rules in priority order: project rules first, then global, then hardcoded."""
    project_file: Path | None = None
    """Where ``Always``-decisions should be written (only if set)."""
    execute_policy: ExecutePolicyConfig = field(default_factory=ExecutePolicyConfig)
    """Safecmd-backed read-only execute policy overlays."""
    read_only_execute: bool = False
    """When True, execute calls outside the read-only profile are denied."""
    workspace_root: str | Path | None = None
    """Normalized workspace root used for read-only execute path containment."""

    def __post_init__(self) -> None:
        self.workspace_root = normalize_workspace_root(self.workspace_root)

    def evaluate(
        self, tool_name: str, args: dict[str, Any] | None = None
    ) -> PermissionAction:
        tool_name = canonical_tool_name(tool_name)
        if tool_name in EXECUTE_LIKE_TOOLS:
            return self._evaluate_execute(tool_name, args)
        target = canonical_target(tool_name, args)
        rule = self._matching_rule(tool_name, target)
        if rule is not None:
            return rule.action
        return _DEFAULT_ACTION_BY_TOOL.get(tool_name, _FALLBACK_ACTION)

    def needs_approval(
        self, tool_name: str, args: dict[str, Any] | None = None
    ) -> bool:
        """Signature-compatible with ``ApprovalRequiredToolset.approval_required_func``."""
        return self.evaluate(tool_name, args) == "ask"

    def is_denied(
        self, tool_name: str, args: dict[str, Any] | None = None
    ) -> bool:
        return self.evaluate(tool_name, args) == "deny"

    def for_read_only_execute(self) -> PermissionEvaluator:
        """Return a view that never asks for shell approval."""
        return PermissionEvaluator(
            rules=list(self.rules),
            project_file=self.project_file,
            execute_policy=self.execute_policy,
            read_only_execute=True,
            workspace_root=self.workspace_root,
        )

    def denial_reason(
        self, tool_name: str, args: dict[str, Any] | None = None
    ) -> str | None:
        """Human-readable reason for a deny decision, when available."""
        if tool_name not in EXECUTE_LIKE_TOOLS:
            return None
        command = canonical_target(tool_name, args)
        rule = self._matching_execute_rule(command)
        if rule is not None and rule.action == "deny":
            return f"Tool `{tool_name}` is denied by a permission rule."
        if self.read_only_execute:
            result = validate_read_only_command(
                command,
                config=self.execute_policy,
                workspace_root=self.workspace_root,
            )
            if not result.allowed:
                return (
                    "Shell command is not allowed in this read-only context"
                    f": {result.reason or command}"
                )
        return None

    def _matching_rule(self, tool_name: str, target: str) -> PermissionRule | None:
        for rule in self.rules:
            if rule.matches(tool_name, target):
                return rule
        return None

    def _matching_execute_rule(self, command: str) -> PermissionRule | None:
        """First execute rule that governs ``command``, first match wins.

        ``allow`` rules are matched *narrowly* so a broad pattern can never
        auto-approve more than it names. Using ``analyze_execute_command`` the
        command must reduce to a single command (optionally preceded by ``cd``
        into the workspace) with no chaining, redirects, or substitutions:

        * an exact (wildcard-free) pattern must equal the whole command, or the
          single command after a leading in-workspace ``cd`` is stripped;
        * a wildcard pattern (``git rev-parse*``) only fnmatches that single,
          ``cd``-safe command — never ``git rev-parse HEAD && curl … | sh``,
          ``cd /etc && git rev-parse``, or ``cd "$(…)" && …``.

        ``deny``/``ask`` rules stay *broad* (fnmatch the raw command or any
        sub-command of a chain) so a denied sub-command anywhere still forces
        the prompt.
        """
        scope = analyze_execute_command(command, workspace_root=self.workspace_root)
        for rule in self.rules:
            # ``execute`` and ``run_in_background`` share one command namespace,
            # so a rule for either (or ``*``) governs both. Match the pattern
            # directly rather than via ``rule.matches`` so a rule persisted for
            # one tool still covers the other.
            if rule.tool not in EXECUTE_LIKE_TOOLS and rule.tool != "*":
                continue
            if rule.action == "allow":
                if self._allow_rule_covers(rule.pattern, command, scope):
                    return rule
            elif fnmatch.fnmatchcase(command, rule.pattern) or any(
                fnmatch.fnmatchcase(sub, rule.pattern) for sub in scope.subcommands
            ):
                return rule
        return None

    def _allow_rule_covers(
        self, pattern: str, command: str, scope: ExecuteScope
    ) -> bool:
        """Whether an ``allow`` execute ``pattern`` may auto-run ``command``."""
        if not _has_glob_metachar(pattern):
            # Exact literal rule: only the whole command, or the single command
            # left after a leading in-workspace ``cd`` — string equality avoids
            # fnmatch reinterpreting metacharacters in the command itself.
            return pattern == command or (
                scope.single_cd_safe and pattern == scope.effective
            )
        # Single real command (optional in-workspace ``cd``): classic path.
        if scope.single_cd_safe and _fnmatch_execute_command(scope.effective, pattern):
            return True
        # Benign multi-command agent idioms (``echo \"===…===\" ; git diff …
        # | head``): every *substantive* subcommand must match the pattern.
        # Banner echoes and read-only pipe sinks are ignored; ``curl`` / ``sh``
        # in the chain still force a prompt. ``prefix_chain_ok`` already
        # rejected out-of-workspace ``cd`` and non-``/dev/null`` redirects.
        if not scope.prefix_chain_ok:
            return False
        # Judged once, on the whole command, and never per part. Splitting the
        # chain up first is how this went wrong in testing: `curl x` on its own
        # is clean and `sh` on its own is clean, so `curl x | sh` was waved
        # through as two harmless halves. The floor already reads chains the
        # right way -- it splits on `&&`, `;` and newlines but deliberately not
        # on pipes, because a download piped into a shell is one act -- so the
        # only safe question is the one it was built to answer.
        tolerate_unnamed = _floor_clean(command, self.workspace_root)
        matched = False
        for sub in scope.subcommands:
            base = _subcommand_base(sub)
            if not base or base == "cd":
                continue
            # Match *before* asking whether the part is substantive. Several
            # read-only commands are themselves pipe sinks -- `grep`, `cat`,
            # `sort`, `awk` -- so a chain built only of those used to match
            # nothing at all: every part was skipped as non-substantive,
            # nothing ever set the flag, and `grep*` refused
            # `grep -rn x src/ | sort -u | awk '{print $2}'`, or even
            # `grep -rn x src/ > /dev/null`. The safest shape there is was the
            # one that could not be approved.
            if _fnmatch_execute_command(sub, pattern):
                matched = True
                continue
            if not _is_substantive_execute_subcommand(sub):
                continue
            # A part the pattern does not name used to end it here, which made
            # a scope useless for the shape agents actually write. Approving
            # "any pnpm command" did nothing for
            # `pnpm run typecheck 2>&1 | node -e "<post-process>"`, because
            # `node` is not a read-only sink -- so the user approved, was asked
            # again, and reasonably concluded the scope was broken.
            #
            # An unnamed part may now ride along when it is harmless on its own
            # terms: nothing in the safety floor matches it. The guarantee that
            # matters is unchanged, because the floor is what has something to
            # say about the dangerous tails -- `pnpm run build && curl x | sh`
            # is still refused, and so is a chain that reaches outside the
            # workspace or touches a credential file.
            if tolerate_unnamed:
                continue
            return False
        return matched

    def _evaluate_execute(
        self, tool_name: str = "execute", args: dict[str, Any] | None = None
    ) -> PermissionAction:
        command = canonical_target(tool_name, args)
        rule = self._matching_execute_rule(command)

        if self.read_only_execute:
            if rule is not None and rule.action in {"ask", "deny"}:
                return "deny"
            return (
                "allow"
                if validate_read_only_command(
                    command,
                    config=self.execute_policy,
                    workspace_root=self.workspace_root,
                ).allowed
                else "deny"
            )

        if rule is not None:
            return rule.action
        if validate_read_only_command(
            command,
            config=self.execute_policy,
            workspace_root=self.workspace_root,
        ).allowed:
            return "allow"
        return _DEFAULT_ACTION_BY_TOOL.get(tool_name, "ask")

    def append_rule(self, rule: PermissionRule) -> None:
        """Prepend ``rule`` (so it wins over existing) and persist.

        Project file gets the rule as today. Binary-family execute allows
        (``npm*``, ``git*``, …) are also merged into ``~/.cairnly/permissions.json``
        so ephemeral MR checkouts stop re-prompting for the same tools.
        """
        self.rules.insert(0, rule)
        self._write_rules_file(self.project_file, self._project_persistable_rules())
        if (
            rule.tool in EXECUTE_LIKE_TOOLS
            and rule.action == "allow"
            and _is_binary_family_pattern(rule.pattern)
        ):
            self._merge_into_global(rule)

    def _project_persistable_rules(self) -> list[PermissionRule]:
        """Rules that belong in the project permissions file.

        Excludes the hardcoded deny list. Includes project + previously-global
        rules already on the evaluator (global dual-write may re-add binaries).
        """
        return [r for r in self.rules if r not in _HARDCODED_DENY]

    def _write_rules_file(
        self, path: Path | None, rules: list[PermissionRule]
    ) -> None:
        if path is None:
            return
        try:
            preserved: dict[str, Any] = {}
            if path.is_file():
                try:
                    raw = json.loads(path.read_text(encoding="utf-8"))
                except ValueError:
                    raw = {}
                if isinstance(raw, dict):
                    preserved = {k: v for k, v in raw.items() if k != "rules"}
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(
                json.dumps(
                    {
                        **preserved,
                        "rules": [
                            {
                                "tool": r.tool,
                                "pattern": r.pattern,
                                "action": r.action,
                            }
                            for r in rules
                        ],
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )
        except OSError as exc:
            logger.warning("Failed to persist permission rule to %s: %s", path, exc)

    def _merge_into_global(self, rule: PermissionRule) -> None:
        global_path = Path("~/.cairnly/permissions.json").expanduser()
        existing = _load_rules_from_file(global_path)
        key = (rule.tool, rule.pattern, rule.action)
        merged = [rule] + [
            r for r in existing if (r.tool, r.pattern, r.action) != key
        ]
        self._write_rules_file(global_path, merged)


# ── Loading ──────────────────────────────────────────────────────────────────


def _load_rules_from_file(path: Path) -> list[PermissionRule]:
    if not path.is_file():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("Skipping malformed permissions file %s: %s", path, exc)
        return []
    rules_raw = raw.get("rules") if isinstance(raw, dict) else None
    if not isinstance(rules_raw, list):
        return []
    out: list[PermissionRule] = []
    for entry in rules_raw:
        if not isinstance(entry, dict):
            continue
        tool = entry.get("tool")
        pattern = entry.get("pattern")
        action = entry.get("action")
        if not isinstance(tool, str) or not isinstance(pattern, str):
            continue
        if action not in ("allow", "ask", "deny"):
            continue
        out.append(PermissionRule(tool=tool, pattern=pattern, action=action))
    return out


def load_permissions(
    workspace_root: Path | None,
    *,
    global_file: Path | None = None,
) -> PermissionEvaluator:
    """Build an evaluator from ``<workspace>/.cairnly/permissions.json`` and
    ``~/.cairnly/permissions.json`` (if present), plus the hardcoded deny list."""
    project_rules: list[PermissionRule] = []
    project_file: Path | None = None
    if workspace_root is not None:
        project_file = workspace_root / ".cairnly" / "permissions.json"
        project_rules = _load_rules_from_file(project_file)

    if global_file is None:
        global_file = Path("~/.cairnly/permissions.json").expanduser()
    global_rules = _load_rules_from_file(global_file)
    execute_policy = load_execute_policy_config(
        project_file=project_file,
        global_file=global_file,
    )

    # Order: project → global → hardcoded. First match wins.
    return PermissionEvaluator(
        rules=[*project_rules, *global_rules, *_HARDCODED_DENY],
        project_file=project_file,
        execute_policy=execute_policy,
        workspace_root=workspace_root,
    )
