"""Standalone SQLite persistence and memory cache for stream snapshots."""

from __future__ import annotations

import asyncio
import contextlib
import time
import uuid
from collections.abc import Callable
from pathlib import Path

import aiosqlite
from cairnly_sdk.client.session import (
    InMemoryStreamSessionStore,
    PendingInteractionKind,
    StreamSessionState,
    StreamStatus,
)


class SqliteStreamSessionStore:
    """Persist the latest per-chat stream projection in a dedicated database.

    This database is deliberately separate from ``cairnly.db``: stream snapshots
    are bounded, replaceable transport state, while chat history is durable
    JSONL data indexed by the main database.
    """

    INTERRUPTED_ERROR = "Stream interrupted while the runtime was unavailable."
    TERMINAL_TTL_SECONDS = 300
    SCHEMA_VERSION = 1
    _COLUMNS = {
        "chat_id",
        "stream_id",
        "seq",
        "status",
        "state",
        "owner_id",
        "pending_kind",
        "pending_request_id",
        "updated_at",
        "terminal_expires_at",
    }

    def __init__(
        self,
        db: aiosqlite.Connection,
        path: Path,
        *,
        terminal_ttl_seconds: float,
        owner_id: str,
        clock: Callable[[], float],
    ) -> None:
        self._db = db
        self.path = path
        self._terminal_ttl_seconds = terminal_ttl_seconds
        self._owner_id = owner_id
        self._clock = clock
        self._lock = asyncio.Lock()
        self._closed = False

    @classmethod
    async def open(
        cls,
        path: str | Path,
        *,
        terminal_ttl_seconds: float = TERMINAL_TTL_SECONDS,
        owner_id: str | None = None,
        clock: Callable[[], float] = time.time,
    ) -> SqliteStreamSessionStore:
        if terminal_ttl_seconds <= 0:
            raise ValueError("terminal_ttl_seconds must be greater than zero")

        db_path = Path(path)
        db_path.parent.mkdir(parents=True, exist_ok=True)
        db = await aiosqlite.connect(db_path)
        db.row_factory = aiosqlite.Row
        try:
            await db.execute("PRAGMA journal_mode=WAL")
            await db.execute("PRAGMA synchronous=NORMAL")
            await db.execute("PRAGMA busy_timeout=5000")
            await db.execute("PRAGMA wal_autocheckpoint=256")
            await db.execute("PRAGMA journal_size_limit=1048576")
            await db.execute("PRAGMA auto_vacuum=INCREMENTAL")
            await db.execute(
                """
                CREATE TABLE IF NOT EXISTS stream_session (
                    chat_id TEXT PRIMARY KEY,
                    stream_id TEXT NOT NULL,
                    seq INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    state TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    pending_kind TEXT,
                    pending_request_id TEXT,
                    updated_at REAL NOT NULL,
                    terminal_expires_at REAL
                )
                """
            )
            await db.execute(
                """
                CREATE INDEX IF NOT EXISTS ix_stream_session_pending_request
                ON stream_session(pending_request_id)
                """
            )
            await db.execute(
                """
                CREATE INDEX IF NOT EXISTS ix_stream_session_terminal_expiry
                ON stream_session(terminal_expires_at)
                """
            )
            cursor = await db.execute("PRAGMA table_info(stream_session)")
            columns = {str(row[1]) for row in await cursor.fetchall()}
            if columns != cls._COLUMNS:
                raise RuntimeError(
                    "Unsupported stream snapshot database schema; "
                    f"expected {sorted(cls._COLUMNS)}, found {sorted(columns)}"
                )
            cursor = await db.execute("PRAGMA user_version")
            version_row = await cursor.fetchone()
            version = int(version_row[0]) if version_row is not None else 0
            if version not in (0, cls.SCHEMA_VERSION):
                raise RuntimeError(f"Unsupported stream snapshot database version: {version}")
            await db.execute(f"PRAGMA user_version={cls.SCHEMA_VERSION}")
            await db.commit()
        except BaseException:
            await db.close()
            raise

        store = cls(
            db,
            db_path,
            terminal_ttl_seconds=terminal_ttl_seconds,
            owner_id=owner_id or uuid.uuid4().hex,
            clock=clock,
        )
        await store._recover_interrupted_sessions()
        return store

    @staticmethod
    def _pending_columns(state: StreamSessionState) -> tuple[str | None, str | None]:
        pending = state.pending_deferred
        if pending is None:
            return None, None
        return pending.kind.value, pending.request_id

    def _row_values(self, state: StreamSessionState) -> tuple[object, ...]:
        pending_kind, pending_request_id = self._pending_columns(state)
        now = self._clock()
        terminal = state.status in (StreamStatus.done, StreamStatus.error)
        return (
            state.chat_id,
            state.stream_id,
            state.seq,
            state.status.value,
            # Delegated activity can grow with every child's output. It only
            # restores a live panel, and children do not survive a restart.
            state.model_dump_json(exclude={"sub_agent_tasks"}),
            self._owner_id,
            pending_kind,
            pending_request_id,
            now,
            now + self._terminal_ttl_seconds if terminal else None,
        )

    async def _upsert(self, state: StreamSessionState) -> None:
        await self._db.execute(
            """
            INSERT INTO stream_session (
                chat_id, stream_id, seq, status, state, owner_id,
                pending_kind, pending_request_id, updated_at,
                terminal_expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(chat_id) DO UPDATE SET
                stream_id = excluded.stream_id,
                seq = excluded.seq,
                status = excluded.status,
                state = excluded.state,
                owner_id = excluded.owner_id,
                pending_kind = excluded.pending_kind,
                pending_request_id = excluded.pending_request_id,
                updated_at = excluded.updated_at,
                terminal_expires_at = excluded.terminal_expires_at
            WHERE excluded.stream_id != stream_session.stream_id
               OR excluded.seq >= stream_session.seq
            """,
            self._row_values(state),
        )

    async def create(self, state: StreamSessionState) -> None:
        async with self._lock:
            await self._upsert(state)
            if state.status in (StreamStatus.done, StreamStatus.error):
                cursor = await self._db.execute(
                    """
                    DELETE FROM stream_session
                    WHERE terminal_expires_at IS NOT NULL
                      AND terminal_expires_at <= ?
                    """,
                    (self._clock(),),
                )
                if cursor.rowcount > 0:
                    await self._db.execute("PRAGMA incremental_vacuum(64)")
            await self._db.commit()

    async def save(self, state: StreamSessionState) -> None:
        await self.create(state)

    async def _recover_interrupted_sessions(self) -> None:
        """Bound stale non-interactive streams left by a previous process."""
        async with self._lock:
            cursor = await self._db.execute(
                """
                SELECT state
                FROM stream_session
                WHERE owner_id != ? AND terminal_expires_at IS NULL
                """,
                (self._owner_id,),
            )
            changed = False
            for row in await cursor.fetchall():
                state = StreamSessionState.model_validate_json(row["state"])
                if self._can_resume_after_restart(state):
                    continue
                state.seq += 1
                state.status = StreamStatus.error
                state.error = state.error or self.INTERRUPTED_ERROR
                state.error_code = state.error_code or "stream_interrupted"
                state.pending_deferred = None
                await self._upsert(state)
                changed = True
            if changed:
                await self._db.commit()

    @staticmethod
    def _can_resume_after_restart(state: StreamSessionState) -> bool:
        """Whether this stream is one the user can still answer, post-restart.

        An approval or elicitation the user has not answered yet survives a
        restart: the question is still on screen and answering it resumes the
        turn. Everything else died with its process and has to be bounded, or
        the client is shown a turn that nothing will ever finish -- no `done`,
        no `error`, a spinner until someone presses Stop (issue #357).

        The status is checked as well as the interaction, because the two can
        disagree: a turn that resumed past its approval goes back to
        ``streaming`` while ``pending_deferred`` may still name the approval it
        just finished with. Only a stream actually parked on the client is
        resumable, and that is what the status says.
        """

        pending = state.pending_deferred
        if pending is None or state.status not in (
            StreamStatus.awaiting_client,
            StreamStatus.eliciting,
        ):
            return False
        return pending.kind in (
            PendingInteractionKind.approval,
            PendingInteractionKind.elicitation,
        )

    async def load(self, chat_id: str) -> StreamSessionState | None:
        async with self._lock:
            cursor = await self._db.execute(
                """
                SELECT state, owner_id, terminal_expires_at
                FROM stream_session
                WHERE chat_id = ?
                """,
                (chat_id,),
            )
            row = await cursor.fetchone()
            if row is None:
                return None
            expires_at = row["terminal_expires_at"]
            if expires_at is not None and float(expires_at) <= self._clock():
                await self._db.execute("DELETE FROM stream_session WHERE chat_id = ?", (chat_id,))
                await self._db.commit()
                return None

            state = StreamSessionState.model_validate_json(row["state"])
            active = state.status not in (StreamStatus.done, StreamStatus.error)
            if (
                active
                and row["owner_id"] != self._owner_id
                and not self._can_resume_after_restart(state)
            ):
                state.seq += 1
                state.status = StreamStatus.error
                state.error = state.error or self.INTERRUPTED_ERROR
                state.error_code = state.error_code or "stream_interrupted"
                state.pending_deferred = None
                await self._upsert(state)
                await self._db.commit()
            return state

    async def find_pending_interaction(self, request_id: str) -> StreamSessionState | None:
        async with self._lock:
            cursor = await self._db.execute(
                """
                SELECT chat_id
                FROM stream_session
                WHERE pending_request_id = ?
                  AND pending_kind IN (?, ?)
                LIMIT 1
                """,
                (
                    request_id,
                    PendingInteractionKind.approval.value,
                    PendingInteractionKind.elicitation.value,
                ),
            )
            row = await cursor.fetchone()
        if row is None:
            return None
        state = await self.load(str(row["chat_id"]))
        pending = state.pending_deferred if state is not None else None
        if pending is None or pending.request_id != request_id:
            return None
        return state

    async def pending_chat_ids(self, kind: PendingInteractionKind) -> set[str]:
        async with self._lock:
            cursor = await self._db.execute(
                """
                SELECT chat_id
                FROM stream_session
                WHERE pending_kind = ? AND terminal_expires_at IS NULL
                """,
                (kind.value,),
            )
            return {str(row["chat_id"]) for row in await cursor.fetchall()}

    async def prune_expired(self) -> int:
        async with self._lock:
            cursor = await self._db.execute(
                """
                DELETE FROM stream_session
                WHERE terminal_expires_at IS NOT NULL
                  AND terminal_expires_at <= ?
                """,
                (self._clock(),),
            )
            await self._db.commit()
            count = max(cursor.rowcount, 0)
            if count:
                await self._db.execute("PRAGMA incremental_vacuum(64)")
                await self._db.commit()
            return count

    async def flush(self, chat_id: str) -> None:
        """Writes commit synchronously; there is no deferred buffer to flush."""

    async def mark_terminal(self, chat_id: str) -> None:
        state = await self.load(chat_id)
        if state is None:
            return
        if state.status not in (StreamStatus.done, StreamStatus.error):
            state.status = StreamStatus.done
            state.pending_deferred = None
        await self.save(state)

    async def cancel(self, chat_id: str) -> None:
        state = await self.load(chat_id)
        if state is None:
            return
        state.status = StreamStatus.error
        state.error = "Cancelled"
        state.error_code = "cancelled"
        state.pending_deferred = None
        await self.save(state)

    async def delete(self, chat_id: str) -> None:
        async with self._lock:
            await self._db.execute("DELETE FROM stream_session WHERE chat_id = ?", (chat_id,))
            await self._db.commit()

    async def close(self) -> None:
        if self._closed:
            return
        async with self._lock:
            if self._closed:
                return
            await self._db.execute("PRAGMA optimize")
            await self._db.execute("PRAGMA incremental_vacuum")
            await self._db.commit()
            cursor = await self._db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            await cursor.fetchall()
            await self._db.close()
            self._closed = True


class CachedStreamSessionStore:
    """Memory-fronted stream store with debounced standalone SQLite writes."""

    def __init__(
        self,
        durable: SqliteStreamSessionStore,
        *,
        debounce_seconds: float = 0.15,
    ) -> None:
        if debounce_seconds < 0:
            raise ValueError("debounce_seconds must not be negative")
        self._durable = durable
        self._memory = InMemoryStreamSessionStore(
            terminal_ttl_seconds=durable._terminal_ttl_seconds
        )
        self._debounce_seconds = debounce_seconds
        self._pending: dict[str, StreamSessionState] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._write_errors: dict[str, Exception] = {}
        self._closed = False

    @property
    def path(self) -> Path:
        return self._durable.path

    async def create(self, state: StreamSessionState) -> None:
        await self._cancel_writer(state.chat_id)
        self._pending.pop(state.chat_id, None)
        await self._memory.create(state)
        await self._durable.create(state.model_copy(deep=True))
        self._write_errors.pop(state.chat_id, None)

    async def load(self, chat_id: str) -> StreamSessionState | None:
        state = await self._memory.load(chat_id)
        if state is not None:
            return state
        state = await self._durable.load(chat_id)
        if state is not None:
            await self._memory.save(state)
        return state

    async def save(self, state: StreamSessionState) -> None:
        if self._closed:
            raise RuntimeError("stream session store is closed")
        await self._memory.save(state)
        chat_id = state.chat_id
        self._pending[chat_id] = state.model_copy(deep=True)
        task = self._tasks.get(chat_id)
        if task is None or task.done():
            self._tasks[chat_id] = asyncio.create_task(self._write_after_debounce(chat_id))

    async def _write_after_debounce(self, chat_id: str) -> None:
        try:
            await asyncio.sleep(self._debounce_seconds)
            state = self._pending.pop(chat_id, None)
            if state is not None:
                await self._durable.save(state)
                self._write_errors.pop(chat_id, None)
        except Exception as exc:
            # A later critical-event flush (or close) retries the latest memory
            # snapshot synchronously, so a transient background failure cannot
            # silently lose a suspended interaction.
            self._write_errors[chat_id] = exc
        finally:
            registered = self._tasks.get(chat_id) is asyncio.current_task()
            if registered:
                self._tasks.pop(chat_id, None)
            if registered and not self._closed and chat_id in self._pending:
                self._tasks[chat_id] = asyncio.create_task(self._write_after_debounce(chat_id))

    async def _cancel_writer(self, chat_id: str) -> None:
        task = self._tasks.pop(chat_id, None)
        if task is None:
            return
        if not task.done():
            task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    async def flush(self, chat_id: str) -> None:
        await self._cancel_writer(chat_id)
        state = await self._memory.load(chat_id)
        self._pending.pop(chat_id, None)
        if state is not None:
            await self._durable.save(state.model_copy(deep=True))
        self._write_errors.pop(chat_id, None)

    async def flush_all(self) -> None:
        chat_ids = set(self._pending) | set(self._tasks) | set(self._write_errors)
        for chat_id in chat_ids:
            await self.flush(chat_id)

    async def find_pending_interaction(self, request_id: str) -> StreamSessionState | None:
        state = await self._durable.find_pending_interaction(request_id)
        if state is not None:
            await self._memory.save(state)
        return state

    async def pending_chat_ids(self, kind: PendingInteractionKind) -> set[str]:
        await self.flush_all()
        return await self._durable.pending_chat_ids(kind)

    async def prune_expired(self) -> int:
        return await self._durable.prune_expired()

    async def mark_terminal(self, chat_id: str) -> None:
        await self._memory.mark_terminal(chat_id)
        await self.flush(chat_id)

    async def cancel(self, chat_id: str) -> None:
        await self._memory.cancel(chat_id)
        await self.flush(chat_id)

    async def delete(self, chat_id: str) -> None:
        await self._cancel_writer(chat_id)
        self._pending.pop(chat_id, None)
        self._write_errors.pop(chat_id, None)
        await self._memory.delete(chat_id)
        await self._durable.delete(chat_id)

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await self.flush_all()
            await self._durable.close()
        except BaseException:
            self._closed = False
            raise
