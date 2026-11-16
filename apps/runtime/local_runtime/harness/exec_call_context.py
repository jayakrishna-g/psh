"""Contextvar carrying the tool-call id of the execute-like tool in flight.

The stall watchdog / live-output streaming in ``backend.async_execute`` emits
``execute_output`` events, and the client needs to attach them to the right
tool-call card in the transcript. The backend itself never learns its
tool-call id (the upstream tool signature is fixed), so the console
capability's toolset wrapper binds it here from ``RunContext.tool_call_id``
just before dispatching the call, and the backend reads it when building
event payloads.

Contextvar (not instance state) because pydantic-ai may run parallel tool
calls as separate tasks — each task snapshots its own context, so concurrent
``execute`` calls can never cross-tag each other's events.
"""

from __future__ import annotations

import contextvars

_current_exec_tool_call_id: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "_current_exec_tool_call_id", default=None
)
_exec_background_allowed: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "_exec_background_allowed", default=False
)
_current_exec_description: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "_current_exec_description", default=None
)


def bind_exec_description(description: str | None) -> contextvars.Token[str | None]:
    return _current_exec_description.set(description.strip() or None if description else None)


def reset_exec_description(token: contextvars.Token[str | None]) -> None:
    _current_exec_description.reset(token)


def current_exec_description() -> str | None:
    """Display metadata for this call; never part of the command or permissions."""
    return _current_exec_description.get()


def bind_exec_background_allowed(allowed: bool) -> contextvars.Token[bool]:
    return _exec_background_allowed.set(allowed)


def reset_exec_background_allowed(token: contextvars.Token[bool]) -> None:
    _exec_background_allowed.reset(token)


def exec_background_allowed() -> bool:
    """Per-call capability policy; shared parent/child backends cannot leak it."""
    return _exec_background_allowed.get()


def bind_exec_tool_call_id(call_id: str | None) -> contextvars.Token[str | None]:
    """Set the current execute tool-call id; returns a reset token."""
    return _current_exec_tool_call_id.set(call_id)


def reset_exec_tool_call_id(token: contextvars.Token[str | None]) -> None:
    _current_exec_tool_call_id.reset(token)


def current_exec_tool_call_id() -> str | None:
    """The tool-call id of the execute-like call in flight, or ``None``
    outside one (direct backend use, tests, background shells)."""
    return _current_exec_tool_call_id.get()
