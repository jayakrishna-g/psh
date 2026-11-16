"""The scheduler saga: what the socket payloads carry for each lifecycle fact.

Handlers are plain async functions whose DI defaults are only applied by the
router, so they can be called directly with explicit collaborators.
"""

from __future__ import annotations

from typing import Any

import pytest
from local_runtime.scheduled_tasks import events_router as saga
from local_runtime.schemas.scheduler_events import (
    SchedulerRunCompleted,
    SchedulerRunInputRequired,
    SchedulerRunStarted,
    SchedulerTaskCancelled,
    SchedulerTaskScheduled,
)


class FakeEmitter:
    def __init__(self) -> None:
        self.broadcasts: list[tuple[str, dict[str, Any]]] = []

    async def broadcast(self, event: str, payload: dict[str, Any]) -> None:
        self.broadcasts.append((event, payload))


FACTS = {
    "workspace_id": "ws_1",
    "scope_key": "ws_1",
    "task_id": "task_1",
    "task_title": "Morning MR summary",
    "delivery": "notify",
    "schedule_summary": "Weekdays at 09:00",
    "workspace_label": "ai_tools",
    "model": "kimi-k3",
    "next_run_at": "2026-08-28T09:00:00+00:00",
}


async def test_task_scheduled_broadcasts_the_task_details():
    emitter = FakeEmitter()
    await saga.on_task_scheduled(
        SchedulerTaskScheduled(**FACTS, reason="created"), emit_socket=emitter
    )

    event, payload = emitter.broadcasts[0]
    assert event == "scheduler_task_event"
    assert payload["kind"] == "scheduled" and payload["reason"] == "created"
    assert payload["task_title"] == "Morning MR summary"
    assert payload["schedule_summary"] == "Weekdays at 09:00"
    assert payload["model"] == "kimi-k3"


async def test_run_started_broadcasts_the_run_chat():
    emitter = FakeEmitter()
    await saga.on_run_started(
        SchedulerRunStarted(**FACTS, run_id="run_1", chat_id="chat_1"), emit_socket=emitter
    )

    event, payload = emitter.broadcasts[0]
    assert event == "scheduler_task_event"
    assert payload["kind"] == "started" and payload["chat_id"] == "chat_1"
    assert payload["run_id"] == "run_1"


async def test_completed_and_failed_runs_carry_outcome_and_error():
    emitter = FakeEmitter()
    await saga.on_run_completed(
        SchedulerRunCompleted(
            **FACTS, chat_id="c1", outcome="success", error=None,
            task_status="active", duration_seconds=12.5,
        ),
        emit_socket=emitter,
    )
    await saga.on_run_completed(
        SchedulerRunCompleted(
            **FACTS, chat_id="c2", outcome="error", error="MCP connection refused",
            task_status="active", duration_seconds=1.0,
        ),
        emit_socket=emitter,
    )

    (_, ok), (_, failed) = emitter.broadcasts
    assert ok["outcome"] == "success" and ok["duration_seconds"] == 12.5
    assert failed["outcome"] == "error" and failed["error"] == "MCP connection refused"


async def test_an_interrupted_run_keeps_its_own_outcome():
    emitter = FakeEmitter()
    await saga.on_run_completed(
        SchedulerRunCompleted(
            **FACTS,
            chat_id="c1",
            outcome="interrupted",
            error="Interrupted - the machine slept for 15m during the run.",
            task_status="active",
        ),
        emit_socket=emitter,
    )
    payload = emitter.broadcasts[0][1]
    assert payload["outcome"] == "interrupted"
    assert "slept for 15m" in payload["error"]


async def test_auto_paused_run_reports_the_pause():
    emitter = FakeEmitter()
    await saga.on_run_completed(
        SchedulerRunCompleted(
            **FACTS, chat_id="c1", outcome="error", error="boom",
            task_status="failed", auto_paused=True,
        ),
        emit_socket=emitter,
    )
    payload = emitter.broadcasts[0][1]
    assert payload["auto_paused"] is True
    assert payload["task_status"] == "failed"


@pytest.mark.parametrize("notify_desktop", [True, False])
async def test_the_desktop_notification_flag_rides_the_wire(notify_desktop):
    """The desktop gates its own notification on `notify_desktop`."""
    emitter = FakeEmitter()
    await saga.on_run_completed(
        SchedulerRunCompleted(
            **{**FACTS, "delivery": "silent", "notify_desktop": notify_desktop},
            chat_id="c1", outcome="success", error=None, task_status="active",
        ),
        emit_socket=emitter,
    )
    assert emitter.broadcasts[0][0] == "scheduler_run_completed"
    assert emitter.broadcasts[0][1]["notify_desktop"] is notify_desktop


async def test_run_completed_keeps_the_wire_keys_the_desktop_consumes():
    emitter = FakeEmitter()
    await saga.on_run_completed(
        SchedulerRunCompleted(
            **FACTS, chat_id="c1", outcome="success", error=None, task_status="active",
        ),
        emit_socket=emitter,
    )
    payload = emitter.broadcasts[0][1]
    for key in (
        "workspace_id", "task_id", "task_title", "chat_id",
        "outcome", "error", "delivery", "task_status",
    ):
        assert key in payload, key


async def test_input_required_broadcasts_the_blocked_chat():
    emitter = FakeEmitter()
    await saga.on_run_input_required(
        SchedulerRunInputRequired(**FACTS, chat_id="chat_1"), emit_socket=emitter
    )
    event, payload = emitter.broadcasts[0]
    assert event == "scheduler_run_input_required"
    assert payload["chat_id"] == "chat_1"


@pytest.mark.parametrize("reason", ["paused", "deleted"])
async def test_cancelled_task_names_what_happened(reason):
    emitter = FakeEmitter()
    await saga.on_task_cancelled(
        SchedulerTaskCancelled(**FACTS, reason=reason), emit_socket=emitter
    )
    event, payload = emitter.broadcasts[0]
    assert event == "scheduler_task_event"
    assert payload["kind"] == "cancelled" and payload["reason"] == reason
