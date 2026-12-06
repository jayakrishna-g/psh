"""Record background work while it runs; reconcile it after a restart.

Background shells and handed-off subagents live in Runtime memory, so a
restart loses them silently. The recorder keeps one durable row per task
while it runs. At startup, rows an earlier process left running become
interrupted: the chat shows them as "Interrupted by restart", and an agent
that was watching one is told once, through the steering queue.
"""

from __future__ import annotations

import time
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import replace
from typing import TYPE_CHECKING
from xml.etree import ElementTree as ET

import structlog
from cairnly_sdk.client.ws_protocol import PromptMessage

from local_runtime.persistence.sql.background_task_store import (
    SqliteBackgroundTaskStore,
    TaskRecord,
    interrupted_view,
)
from local_runtime.persistence.sql.models import BackgroundTaskModel

if TYPE_CHECKING:
    from local_runtime.persistence.sql.steering_queue_store import SqliteSteeringQueueStore

logger = structlog.get_logger(__name__)

# Shown per chat after a restart; older interrupted work is in the database.
INTERRUPTED_SHOWN_PER_CHAT = 20


class BackgroundTaskRecorder:
    """Write a task's row only when it starts, ends or changes its watch."""

    def __init__(self, store: SqliteBackgroundTaskStore) -> None:
        self._store = store
        # Running tasks as last written, so a vanished one can be ended.
        self._written: dict[tuple[str, str, str], TaskRecord] = {}

    async def observe(
        self, chat_id: str, shells: list[dict], children: list[dict], monitors: list[dict]
    ) -> None:
        watching = {monitor["task_id"] for monitor in monitors if monitor.get("listening")}
        changed = []
        present = set()
        for record in _records(chat_id, shells, children, watching):
            key = _key(record)
            present.add(key)
            written = self._written.get(key)
            if written is None or _state(written) != _state(record):
                changed.append(record)
        # A replaced backend reaps its shells; they leave the list unended.
        changed += [
            replace(record, running=False, exit_code=None)
            for key, record in self._written.items()
            if key[0] == chat_id and key not in present
        ]
        await self._save(chat_id, changed)

    async def forget_missing(self, live_chat_ids: set[str]) -> None:
        """A closed or evicted chat's backend reaped its work: end its records."""
        gone = [
            replace(record, running=False, exit_code=None)
            for key, record in self._written.items()
            if key[0] not in live_chat_ids
        ]
        for chat_id in {record.chat_id for record in gone}:
            await self._save(chat_id, [record for record in gone if record.chat_id == chat_id])

    async def _save(self, chat_id: str, changed: list[TaskRecord]) -> None:
        if not changed:
            return
        try:
            await self._store.save(changed)
        except Exception:
            logger.warning("Could not record background tasks", chat_id=chat_id, exc_info=True)
            return
        for record in changed:
            if record.running:
                self._written[_key(record)] = record
            else:
                # Ended: its row is final, so stop remembering it.
                self._written.pop(_key(record), None)


def _key(record: TaskRecord) -> tuple[str, str, str]:
    return (record.chat_id, record.kind, record.tool_call_id or record.task_id)


def _state(record: TaskRecord) -> tuple:
    return (record.running, record.exit_code, record.monitored)


def _records(chat_id: str, shells: list[dict], children: list[dict], watching: set[str]) -> Iterator[TaskRecord]:
    now = time.time()
    for shell in shells:
        yield TaskRecord(
            chat_id=chat_id,
            task_id=shell["shell_id"],
            kind="shell",
            tool_call_id=shell.get("tool_call_id"),
            label=shell.get("description") or shell.get("command") or shell["shell_id"],
            started_at=shell.get("started_at") or now,
            running=bool(shell.get("running")),
            exit_code=shell.get("exit_code"),
            monitored=shell["shell_id"] in watching,
            pid=shell.get("pid"),
        )
    for child in children:
        # A child still waited for in its task call ends with the turn.
        if not child.get("detached"):
            continue
        yield TaskRecord(
            chat_id=chat_id,
            task_id=child["task_id"],
            kind="subagent",
            tool_call_id=(child.get("activity") or {}).get("parentToolCallId"),
            label=child.get("description") or child["task_id"],
            started_at=child.get("started_at") or now,
            running=bool(child.get("running")),
            exit_code=child.get("exit_code"),
            monitored=child["task_id"] in watching,
        )


async def recover_background_tasks(
    store: SqliteBackgroundTaskStore, steering_queue: SqliteSteeringQueueStore
) -> dict[str, list[dict]]:
    """Mark earlier processes' work interrupted and tell agents that watched it.

    Returns each chat's interrupted tasks for clients, newest last.
    """
    rows = await store.reconcile()
    shown: dict[str, list[dict]] = defaultdict(list)
    notified = []
    for row in rows:
        shown[row.chat_id].append(interrupted_view(row))
        if row.monitored and not row.notified:
            try:
                # Idempotent: the submission ID names this row.
                await steering_queue.enqueue(lost_task_message(row))
            except Exception:
                logger.warning("Could not report an interrupted task", chat_id=row.chat_id, exc_info=True)
                continue
            notified.append(row.id)
    await store.mark_notified(notified)
    if notified:
        logger.info("Reported interrupted background tasks", count=len(notified))
    return {chat_id: tasks[-INTERRUPTED_SHOWN_PER_CHAT:] for chat_id, tasks in shown.items()}


def lost_task_message(row: BackgroundTaskModel) -> PromptMessage:
    from local_runtime.prompts.runtime_context import render_runtime_context

    summary = f"Task {row.task_id} was interrupted by a Runtime restart."
    guidance = ET.Element("guidance")
    guidance.text = (
        "This is a task status update, not a new user request. The Runtime restarted, so "
        "this task can no longer be followed and its result is unknown. "
        + (
            f"Its process (pid {row.pid}) is still running without the Runtime. "
            if row.still_running else ""
        )
        + "Check its outcome before relying on it; do not restart it unless the user asks. "
        "Briefly tell the user in normal chat text."
    )
    task = ET.Element("task", {"id": row.task_id, "event": "lost", "status": "interrupted"})
    for name, value in (
        ("kind", row.kind),
        ("label", row.label),
        ("reason", row.reason),
        ("pid", row.pid if row.still_running else None),
    ):
        if value is not None:
            ET.SubElement(task, name).text = str(value)
    return PromptMessage(
        chat_id=row.chat_id,
        prompt=render_runtime_context("task_notification", [guidance, task]),
        runtime_event={
            "kind": "task_notification",
            "event_id": f"sub_lost_{row.id}",
            "summary": summary,
            "tasks": [{
                "task_id": row.task_id,
                "kind": row.kind,
                "label": row.label,
                "event": "lost",
                "summary": summary,
            }],
        },
        submission_id=f"sub_lost_{row.id}",
    )
