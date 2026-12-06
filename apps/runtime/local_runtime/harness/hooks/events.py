"""What a hook is told, and what it is allowed to say back.

Hooks are the user's own commands, so the contract has to be stable and
boring: a JSON object in on stdin, an exit code and optionally a JSON object
out on stdout. Modelled on Claude Code's hooks so anyone who has written one
there can paste it here.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any


class HookEvent(StrEnum):
    """The points a hook can run at."""

    USER_PROMPT_SUBMIT = "UserPromptSubmit"
    PRE_TOOL_USE = "PreToolUse"
    POST_TOOL_USE = "PostToolUse"
    SESSION_END = "SessionEnd"


#: Exit code that means "stop this", with stderr carrying the reason. Any other
#: non-zero code is a broken hook: it is reported and the turn carries on,
#: because a typo in someone's script must not wedge their agent.
BLOCKING_EXIT_CODE = 2


@dataclass(slots=True)
class HookOutcome:
    """The decision a single hook returned."""

    blocked: bool = False
    #: Shown to the model when blocked, so it can react rather than guess.
    reason: str | None = None
    #: Added to the turn's context -- UserPromptSubmit's reason for existing.
    additional_context: str | None = None
    #: Non-blocking failures: a hook that could not run at all.
    error: str | None = None
    #: ``allow`` from a PreToolUse hook settles the call without asking.
    allowed: bool = False
    #: Replacement arguments for the tool, from ``updatedInput``.
    updated_input: dict[str, Any] | None = None
    #: Replacement result, from ``updatedToolOutput``.
    updated_output: Any = None
    #: ``continue: false`` -- stop the whole turn, not just this step.
    stop_all: bool = False
    stop_reason: str | None = None
    #: Surfaced to the user rather than to the model.
    system_message: str | None = None

    @property
    def ok(self) -> bool:
        return not self.blocked and self.error is None


@dataclass(slots=True)
class HookResults:
    """Every hook that ran for one event, collapsed into one answer.

    Hooks run together, so this has to merge rather than take the first
    answer: a deny beats an allow however they were ordered, every piece of
    context is kept, and the last replacement wins because nothing orders
    them.
    """

    outcomes: list[HookOutcome] = field(default_factory=list)

    @property
    def blocked(self) -> bool:
        return any(outcome.blocked for outcome in self.outcomes)

    @property
    def allowed(self) -> bool:
        """A hook said yes, and none said no."""

        return not self.blocked and any(outcome.allowed for outcome in self.outcomes)

    @property
    def block_reason(self) -> str | None:
        for outcome in self.outcomes:
            if outcome.blocked:
                return outcome.reason or "A hook blocked this."
        return None

    @property
    def additional_context(self) -> str:
        return "\n".join(
            outcome.additional_context
            for outcome in self.outcomes
            if outcome.additional_context
        )

    @property
    def updated_input(self) -> dict[str, Any] | None:
        found = [o.updated_input for o in self.outcomes if o.updated_input is not None]
        return found[-1] if found else None

    @property
    def updated_output(self) -> Any:
        found = [o.updated_output for o in self.outcomes if o.updated_output is not None]
        return found[-1] if found else None

    @property
    def stop_all(self) -> bool:
        return any(outcome.stop_all for outcome in self.outcomes)

    @property
    def stop_reason(self) -> str | None:
        for outcome in self.outcomes:
            if outcome.stop_all:
                return outcome.stop_reason or "A hook stopped the turn."
        return None

    @property
    def system_messages(self) -> list[str]:
        return [o.system_message for o in self.outcomes if o.system_message]

    @property
    def errors(self) -> list[str]:
        return [outcome.error for outcome in self.outcomes if outcome.error]


def payload_for(
    event: HookEvent,
    *,
    session_id: str,
    cwd: str,
    permission_mode: str | None = None,
    model: str | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """The JSON a hook receives on stdin.

    snake_case in, camelCase out, which is what both Claude Code and Codex do
    -- a hook written for either reads the same fields here. ``permission_mode``
    is Cairnly's harness mode (``edit``, ``plan``, ``dangerous-edit``): the thing a
    policy hook keys on when it wants to be stricter outside plan mode.
    """

    payload: dict[str, Any] = {
        "hook_event_name": str(event),
        "session_id": session_id,
        "cwd": cwd,
    }
    if permission_mode is not None:
        payload["permission_mode"] = permission_mode
    if model is not None:
        payload["model"] = model
    payload.update(extra or {})
    return payload
