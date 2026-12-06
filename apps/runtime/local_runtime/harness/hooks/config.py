"""Finding and reading hook definitions.

Two locations, the same pair skills already use:

1. ``~/.cairnly/hooks.json``            -- global, every workspace
2. ``<workspace>/.cairnly/hooks.json``  -- this project

Both are read and both run, global first, so a project can add to what a
machine already does rather than having to restate it.

A malformed file is reported and skipped. Hooks are a convenience; a stray
comma in one of them must not stop someone working.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import structlog
from local_runtime.harness.hooks.events import HookEvent
from local_runtime.harness.tool_names import tool_name_spellings

logger = structlog.get_logger(__name__)

HOOKS_FILENAME = "hooks.json"

#: A hook that never returns would hold the turn open forever.
DEFAULT_TIMEOUT_SECONDS = 600.0

#: A prompt is a person waiting, so these get a much shorter leash.
PROMPT_TIMEOUT_SECONDS = 30.0

#: SessionEnd runs while a chat is being torn down. The whole event shares a
#: budget rather than each hook getting its own, because nobody is waiting to
#: read the result and a slow hook here is just a stall.
SESSION_END_BUDGET_SECONDS = 1.5
SESSION_END_MAX_BUDGET_SECONDS = 60.0


def default_timeout_for(event: HookEvent) -> float:
    if event is HookEvent.USER_PROMPT_SUBMIT:
        return PROMPT_TIMEOUT_SECONDS
    if event is HookEvent.SESSION_END:
        return SESSION_END_BUDGET_SECONDS
    return DEFAULT_TIMEOUT_SECONDS


#: Characters that keep a matcher a plain name (or a list of them). Anything
#: else makes it a regular expression.
_PLAIN_MATCHER = re.compile(r"^[A-Za-z0-9_\-, |]+$")


@dataclass(frozen=True, slots=True)
class HookDefinition:
    """One command, and when to run it."""

    event: HookEvent
    command: str
    #: Tool-name pattern for the tool events. ``None`` or ``"*"`` is everything.
    matcher: str | None = None
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    source: str = "<unknown>"

    def matches(self, subject: str | None) -> bool:
        """Whether this hook applies, given what its event matches against.

        The rule is the one Claude Code uses, so a matcher can be copied over
        and behave the same way:

        * ``"*"``, ``""`` or absent -- everything
        * only letters, digits, ``_``, ``-``, spaces, ``,`` or ``|`` -- an
          exact name, or a list of them separated by ``,`` or ``|``
        * anything else -- a regular expression, **unanchored**, so
          ``^Notebook`` and ``mcp__memory__.*`` mean what they look like

        ``UserPromptSubmit`` has nothing to match against and always fires;
        ``SessionEnd`` matches on why the chat ended.

        A tool event also matches on the tool's older names, so a hook
        written for ``write_file|edit_file`` keeps firing for ``write`` and
        ``edit`` after the rename.
        """

        if self.event is HookEvent.USER_PROMPT_SUBMIT:
            return True
        if not self.matcher or self.matcher in ("*", ""):
            return True
        if subject is None:
            return False
        subjects = (
            tool_name_spellings(subject)
            if self.event in (HookEvent.PRE_TOOL_USE, HookEvent.POST_TOOL_USE)
            else (subject,)
        )
        if _PLAIN_MATCHER.match(self.matcher):
            names = {
                part.strip()
                for part in self.matcher.replace("|", ",").split(",")
                if part.strip()
            }
            return any(name in names for name in subjects)
        try:
            # search, not fullmatch: unanchored is what the pattern syntax
            # implies, and what someone writing `^Notebook` expects.
            return any(re.search(self.matcher, name) is not None for name in subjects)
        except re.error:
            logger.warning(
                "hooks.bad_matcher", matcher=self.matcher, source=self.source
            )
            return False


def _definitions_from(raw: Any, source: str) -> list[HookDefinition]:
    """Parse one file's worth of config.

    Shape, matching Claude Code's so a hook can be moved across unchanged::

        {"hooks": {"PreToolUse": [
            {"matcher": "execute_command",
             "hooks": [{"type": "command", "command": "...", "timeout": 10}]}
        ]}}
    """

    if not isinstance(raw, dict):
        logger.warning("hooks.not_an_object", source=source)
        return []
    groups = raw.get("hooks")
    if not isinstance(groups, dict):
        return []

    found: list[HookDefinition] = []
    for event_name, entries in groups.items():
        try:
            event = HookEvent(event_name)
        except ValueError:
            logger.warning("hooks.unknown_event", hook_event=event_name, source=source)
            continue
        if not isinstance(entries, list):
            logger.warning("hooks.event_not_a_list", hook_event=event_name, source=source)
            continue
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            matcher = entry.get("matcher")
            for hook in entry.get("hooks") or []:
                if not isinstance(hook, dict):
                    continue
                command = hook.get("command")
                if not isinstance(command, str) or not command.strip():
                    logger.warning("hooks.missing_command", hook_event=event_name, source=source)
                    continue
                fallback = default_timeout_for(event)
                timeout = hook.get("timeout", fallback)
                try:
                    timeout = float(timeout)
                except (TypeError, ValueError):
                    timeout = fallback
                found.append(
                    HookDefinition(
                        event=event,
                        command=command,
                        matcher=matcher if isinstance(matcher, str) else None,
                        timeout_seconds=timeout if timeout > 0 else fallback,
                        source=source,
                    )
                )
    return found


def _read(path: Path) -> list[HookDefinition]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except (OSError, json.JSONDecodeError) as exc:
        logger.warning("hooks.unreadable", path=str(path), error=str(exc))
        return []
    return _definitions_from(raw, source=str(path))


def hook_config_paths(workspace_root: Path | None, home: Path | None = None) -> list[Path]:
    """Global first, then project, which is the order they run in."""

    base = home or Path.home()
    paths = [base / ".cairnly" / HOOKS_FILENAME]
    if workspace_root is not None:
        paths.append(Path(workspace_root) / ".cairnly" / HOOKS_FILENAME)
    return paths


def load_hooks(
    workspace_root: Path | None, home: Path | None = None
) -> list[HookDefinition]:
    """Every hook defined for this workspace, in the order they should run."""

    found: list[HookDefinition] = []
    for path in hook_config_paths(workspace_root, home):
        found.extend(_read(path))
    return found


def hooks_for(
    definitions: list[HookDefinition],
    event: HookEvent,
    *,
    subject: str | None = None,
) -> list[HookDefinition]:
    """Hooks for this event whose matcher accepts ``subject``.

    ``subject`` is the tool name for the tool events and the end reason for
    ``SessionEnd`` -- whatever that event matches against.
    """

    return [d for d in definitions if d.event is event and d.matches(subject)]
