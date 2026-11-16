"""Typed turn events.

Each ``TurnEvent`` carries the exact wire ``payload`` dict so it round-trips
losslessly (``from_wire(d).to_wire() == d``) — the golden-A/B safety net for the
streaming migration. Typed subclasses give subscribers something to match on
(``isinstance(ev, TextDelta)``) and convenient accessors, without losing any
field the client expects.

The union: TextDelta · ReasoningDelta · ToolCall · ToolCallArgsDelta ·
ToolResult · Usage · Status · ContextUsage · CompactionStarted ·
CompactionProgress · CompactionFinished · PlanSaved · SubagentEvent ·
ElicitationRequest · ApprovalRequest · PromptCommitted · Committed · Error ·
Done · Raw (escape hatch for any wire type not explicitly modelled).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class TurnEvent:
    """Base turn event wrapping the verbatim wire payload."""

    payload: dict[str, Any]

    @property
    def type(self) -> str:
        return str(self.payload.get("type", ""))

    def to_wire(self) -> dict[str, Any]:
        return dict(self.payload)


class TextDelta(TurnEvent):
    @property
    def text(self) -> str:
        return str(self.payload.get("text", ""))

    @staticmethod
    def of(text: str) -> TextDelta:
        return TextDelta({"type": "text_delta", "text": text})


class ReasoningDelta(TurnEvent):
    @property
    def text(self) -> str:
        return str(self.payload.get("text", ""))


class ToolCall(TurnEvent):
    pass


class ToolCallArgsDelta(TurnEvent):
    pass


class ToolResult(TurnEvent):
    pass


class Usage(TurnEvent):
    pass


class Status(TurnEvent):
    pass


class ContextUsage(TurnEvent):
    pass


class CompactionStarted(TurnEvent):
    pass


class CompactionProgress(TurnEvent):
    pass


class CompactionFinished(TurnEvent):
    pass


class PlanSaved(TurnEvent):
    pass


class SubagentEvent(TurnEvent):
    pass


class ElicitationRequest(TurnEvent):
    pass


class ApprovalRequest(TurnEvent):
    pass


class PromptCommitted(TurnEvent):
    pass


class Committed(TurnEvent):
    pass


class Error(TurnEvent):
    pass


class Done(TurnEvent):
    @staticmethod
    def of() -> Done:
        return Done({"type": "done"})


class Raw(TurnEvent):
    """Escape hatch for any wire type not explicitly modelled."""


_WIRE_TYPE_TO_CLASS: dict[str, type[TurnEvent]] = {
    "text_delta": TextDelta,
    "reasoning_delta": ReasoningDelta,
    "tool_call": ToolCall,
    "tool_call_args_delta": ToolCallArgsDelta,
    "tool_result": ToolResult,
    "usage": Usage,
    "status": Status,
    "context_usage": ContextUsage,
    "compaction_started": CompactionStarted,
    "compaction": CompactionProgress,
    "compaction_finished": CompactionFinished,
    "plan_saved": PlanSaved,
    "sub_agent_event": SubagentEvent,
    "elicitation_request": ElicitationRequest,
    "approval_request": ApprovalRequest,
    "prompt_committed": PromptCommitted,
    "committed_message": Committed,
    "error": Error,
    "done": Done,
}


def from_wire(payload: dict[str, Any]) -> TurnEvent:
    """Build the typed TurnEvent for a wire dict (verbatim payload retained)."""

    cls = _WIRE_TYPE_TO_CLASS.get(str(payload.get("type", "")), Raw)
    return cls(payload)
