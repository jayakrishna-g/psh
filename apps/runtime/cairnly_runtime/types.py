"""Public types and exceptions for the Cairnly runtime SDK."""

from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal

CairnlyMode = Literal["read", "edit", "full_access"]

PUBLIC_TO_RUNTIME_MODE: dict[str, str] = {
    "read": "plan",
    "edit": "edit",
    "full_access": "dangerous-edit",
}
VALID_PUBLIC_MODES = frozenset(PUBLIC_TO_RUNTIME_MODE)


class CairnlyRuntimeError(RuntimeError):
    """Base exception for SDK failures."""


class CairnlyConfigurationError(CairnlyRuntimeError):
    """Raised when SDK construction/configuration is invalid."""


class CairnlyWorkerError(CairnlyRuntimeError):
    """Raised when the private worker process fails."""


class CairnlyProtocolError(CairnlyWorkerError):
    """Raised when the worker returns malformed protocol data."""


class CairnlyPromptError(CairnlyRuntimeError):
    """Raised when prompt execution fails."""


class CairnlyApprovalError(CairnlyPromptError):
    """Raised when an interactive approval is requested in SDK mode."""


class CairnlyElicitationError(CairnlyPromptError):
    """Raised when an interactive elicitation is requested in SDK mode."""


class CairnlyTimeoutError(CairnlyWorkerError):
    """Raised when the worker does not answer in time."""


class CairnlyStructuredOutputError(CairnlyPromptError):
    """Raised when a structured-output helper cannot parse model output."""


@dataclass(slots=True)
class ToolPermissionRequest:
    """One runtime tool call awaiting an SDK permission decision."""

    request_id: str
    tool_call_id: str
    tool_name: str | None
    args: Any = None
    reason: str | None = None
    raw_call: dict[str, Any] = field(default_factory=dict)
    raw_event: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class ToolPermissionDecision:
    """Allow or deny one runtime tool call."""

    approved: bool
    message: str | None = None
    persist: bool = False


PermissionCallback = Callable[
    [ToolPermissionRequest],
    ToolPermissionDecision | bool | dict[str, Any] | None,
]


@dataclass(slots=True)
class PromptResult:
    """Blocking prompt result returned by :meth:`CairnlyAgent.prompt`."""

    text: str
    chat_id: str
    events: list[dict[str, Any]] = field(default_factory=list)
    usage: dict[str, Any] | None = None
    committed_message_id: str | None = None
    user_message_id: str | None = None
    raw: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_payload(cls, payload: dict[str, Any]) -> PromptResult:
        return cls(
            text=str(payload.get("text") or ""),
            chat_id=str(payload.get("chat_id") or ""),
            events=list(payload.get("events") or []),
            usage=payload.get("usage") if isinstance(payload.get("usage"), dict) else None,
            committed_message_id=(
                payload.get("committed_message_id")
                if isinstance(payload.get("committed_message_id"), str)
                else None
            ),
            user_message_id=(
                payload.get("user_message_id")
                if isinstance(payload.get("user_message_id"), str)
                else None
            ),
            raw=dict(payload),
        )


HookEvent = Literal[
    "SessionStart",
    "UserPromptSubmit",
    "Event",
    "PreToolUse",
    "PostToolUse",
    "Stop",
]


@dataclass(slots=True)
class HookInput:
    """Payload passed to SDK hook callbacks."""

    hook_event: str
    chat_id: str | None
    prompt: str | None = None
    runtime_event: dict[str, Any] | None = None
    result: PromptResult | None = None
    event_type: str | None = None
    tool_name: str | None = None
    tool_call_id: str | None = None


HookCallback = Callable[[HookInput], Any]
HookMap = dict[str, HookCallback | list[HookCallback]]


@dataclass(slots=True)
class CairnlyAgentOptions:
    """Configuration for the module-level :func:`cairnly_runtime.query` helper."""

    workspace: str | os.PathLike[str] = "."
    mode: CairnlyMode = "edit"
    model: str | None = None
    api_key: str | None = None
    cwd: str | os.PathLike[str] | None = None
    data_dir: str | os.PathLike[str] | None = None
    mcp_config_path: str | os.PathLike[str] | None = None
    extra_tool_server_ids: list[str] | None = None
    disabled_mcp_server_ids: list[str] | None = None
    instructions: str | None = None
    gateway_url: str | None = None
    registry_url: str | None = None
    supabase_url: str | None = None
    user_id: str | None = None
    user_email: str | None = None
    title: str | None = None
    hooks: HookMap | None = None
    permission_callback: PermissionCallback | None = None
    sdk_mcp_servers: list[Any] | None = None


@dataclass(slots=True)
class TextBlock:
    """Assistant text content block yielded by query iterators."""

    text: str
    type: Literal["text"] = "text"


@dataclass(slots=True)
class AssistantMessage:
    """Assistant text message yielded by query iterators."""

    content: list[TextBlock]
    chat_id: str
    raw_event: dict[str, Any] | None = None
    type: Literal["assistant"] = "assistant"


@dataclass(slots=True)
class EventMessage:
    """Raw runtime event message yielded by query iterators."""

    event: dict[str, Any]
    chat_id: str
    event_type: str
    type: Literal["event"] = "event"


@dataclass(slots=True)
class ResultMessage:
    """Terminal query message with result metadata and the full prompt result."""

    duration_ms: int
    chat_id: str
    result: str
    usage: dict[str, Any] | None = None
    prompt_result: PromptResult | None = None
    subtype: Literal["success"] = "success"
    is_error: bool = False
    type: Literal["result"] = "result"


Message = AssistantMessage | EventMessage | ResultMessage


@dataclass(slots=True)
class CairnlySessionInfo:
    """Read-only SDK session summary from a runtime data directory."""

    session_id: str
    chat_id: str
    user_id: str | None = None
    workspace_id: str | None = None
    workspace_root: str | None = None
    cwd: str | None = None
    title: str | None = None
    tag: str | None = None
    status: str | None = None
    is_pinned: bool = False
    created_at: str | None = None
    updated_at: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class CairnlySessionMessage:
    """Read-only SDK session message from persisted runtime history."""

    session_id: str
    message_id: str
    role: str
    content: str
    created_at: str | None = None
    updated_at: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)
    raw: dict[str, Any] = field(default_factory=dict)


def normalize_mode(mode: str) -> str:
    """Return the runtime harness mode for a public SDK mode."""
    if mode not in PUBLIC_TO_RUNTIME_MODE:
        allowed = ", ".join(sorted(VALID_PUBLIC_MODES))
        raise CairnlyConfigurationError(
            f"Invalid Cairnly mode {mode!r}. Expected one of: {allowed}."
        )
    return PUBLIC_TO_RUNTIME_MODE[mode]
