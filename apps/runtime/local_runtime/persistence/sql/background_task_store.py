"""Records of background work, so a restarted Runtime can tell what it lost.

Background shells and handed-off subagents live only in Runtime memory. While
they run, one row per task names its chat, tool call and process. A Runtime
that starts finds rows a previous process left running: that work was
interrupted, by a crash (the process may still be running) or a shutdown.
"""

from __future__ import annotations

import sys
import time
import uuid
from collections.abc import Iterable
from dataclasses import dataclass

import psutil
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from local_runtime.persistence.sql.models import BackgroundTaskModel

# Interrupted work stays visible this long, then its record is dropped.
INTERRUPTED_RETENTION_SECONDS = 7 * 24 * 3600
# One process of this Runtime.
BOOT_ID = uuid.uuid4().hex


@dataclass(frozen=True)
class TaskRecord:
    chat_id: str
    task_id: str
    kind: str
    tool_call_id: str | None
    label: str
    started_at: float
    running: bool
    exit_code: int | None = None
    monitored: bool = False
    pid: int | None = None


def _row_id(boot_id: str, record: TaskRecord) -> str:
    # Shell IDs restart with each backend, so the tool call keys the work.
    key = record.tool_call_id or record.task_id
    return uuid.uuid5(uuid.NAMESPACE_URL, f"{boot_id}/{record.chat_id}/{record.kind}/{key}").hex


def start_marker(pid: int | None) -> str | None:
    """Evidence that a pid still names the same process, on every platform."""
    from local_runtime.runtime.process_identity import process_start_marker

    if not pid:
        return None
    marker = process_start_marker(pid)
    if marker is None and sys.platform == "win32":
        try:
            # A Windows creation time is the kernel's, not a wall-clock reading.
            marker = f"win32:{psutil.Process(pid).create_time()}"
        except psutil.Error:
            return None
    return marker


def interrupted_view(row: BackgroundTaskModel) -> dict:
    return {
        "task_id": row.task_id,
        "kind": row.kind,
        "tool_call_id": row.tool_call_id,
        "label": row.label,
        "reason": row.reason,
        "pid": row.pid if row.still_running else None,
        "still_running": bool(row.still_running),
        "started_at": row.started_at,
        "ended_at": row.ended_at,
    }


class SqliteBackgroundTaskStore:
    def __init__(self, session_factory: async_sessionmaker[AsyncSession], *, boot_id: str = BOOT_ID) -> None:
        self._sf = session_factory
        self.boot_id = boot_id

    async def save(self, records: Iterable[TaskRecord]) -> None:
        """Insert or update this process's records of running or ended tasks."""
        async with self._sf() as session:
            for record in records:
                row_id = _row_id(self.boot_id, record)
                row = await session.get(BackgroundTaskModel, row_id)
                if row is None and not record.running:
                    continue  # Finished before it was recorded: nothing to reconcile.
                if row is None:
                    row = BackgroundTaskModel(
                        id=row_id,
                        chat_id=record.chat_id,
                        task_id=record.task_id,
                        kind=record.kind,
                        tool_call_id=record.tool_call_id,
                        label=record.label[:1000],
                        pid=record.pid,
                        start_marker=start_marker(record.pid),
                        boot_id=self.boot_id,
                        state="running",
                        started_at=record.started_at,
                    )
                    session.add(row)
                row.monitored = record.monitored
                if not record.running and row.state == "running":
                    row.state = "ended"
                    row.exit_code = record.exit_code
                    row.ended_at = time.time()
            await session.commit()

    async def mark_shutdown(self) -> None:
        """This process is stopping its work: record it as interrupted."""
        async with self._sf() as session:
            await session.execute(
                update(BackgroundTaskModel)
                .where(
                    BackgroundTaskModel.boot_id == self.boot_id,
                    BackgroundTaskModel.state == "running",
                )
                .values(state="interrupted", reason="shutdown", ended_at=time.time())
            )
            await session.commit()

    async def reconcile(self) -> list[BackgroundTaskModel]:
        """At startup: mark earlier processes' running work as interrupted.

        Returns every interrupted record still within retention, newest last.
        A crashed process's shell may still run; it is reported, never killed.
        """
        now = time.time()
        async with self._sf() as session:
            await session.execute(
                delete(BackgroundTaskModel).where(
                    BackgroundTaskModel.state != "running",
                    BackgroundTaskModel.ended_at < now - INTERRUPTED_RETENTION_SECONDS,
                )
            )
            leftovers = (await session.execute(
                select(BackgroundTaskModel).where(
                    BackgroundTaskModel.state == "running",
                    BackgroundTaskModel.boot_id != self.boot_id,
                )
            )).scalars().all()
            for row in leftovers:
                row.state, row.reason, row.ended_at = "interrupted", "crash", now
                row.still_running = bool(row.start_marker and start_marker(row.pid) == row.start_marker)
            await session.commit()
            rows = (await session.execute(
                select(BackgroundTaskModel)
                .where(BackgroundTaskModel.state == "interrupted")
                .order_by(BackgroundTaskModel.ended_at.asc())
            )).scalars().all()
            return list(rows)

    async def mark_notified(self, row_ids: Iterable[str]) -> None:
        ids = list(row_ids)
        if not ids:
            return
        async with self._sf() as session:
            await session.execute(
                update(BackgroundTaskModel)
                .where(BackgroundTaskModel.id.in_(ids))
                .values(notified=True)
            )
            await session.commit()
