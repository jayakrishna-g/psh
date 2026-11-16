"""Events for the ChatLifecycle state machine."""

from __future__ import annotations

from enum import StrEnum


class ChatLifecycleEvent(StrEnum):
    PREPARE_REQUESTED = "prepare_requested"
    PREPARE_SUCCEEDED = "prepare_succeeded"
    PREPARE_FAILED = "prepare_failed"
    TURN_STARTED = "turn_started"
    APPROVAL_REQUESTED = "approval_requested"
    APPROVAL_RESOLVED = "approval_resolved"
    TURN_COMPLETED = "turn_completed"
    TURN_FAILED = "turn_failed"
    STOP_REQUESTED = "stop_requested"
    STOP_READY_TO_PERSIST = "stop_ready_to_persist"
    PERSIST_SUCCEEDED = "persist_succeeded"
    PERSIST_FAILED = "persist_failed"
    ERROR_RECOVERED = "error_recovered"
    SUSPEND_REQUESTED = "suspend_requested"
    STALE_TIMEOUT_ELAPSED = "stale_timeout_elapsed"
    CLOSE_REQUESTED = "close_requested"
