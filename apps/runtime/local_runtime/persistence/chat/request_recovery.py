"""Durable model-request checkpoints, published before provider sends.

A dedicated SQLite database owns checkpoints. Request payloads are stored
separately from mutable scheduling state so retry updates do not rewrite them.
The runtime storage lease remains the outer ownership boundary.

A checkpoint's message history is stored one message per row, keyed by its
content digest, and the payload keeps the ordered digests. Each model step of
a turn re-checkpoints the whole history, so only the messages it adds are
written; the rest are already there from the step before. A long chat's
history is written once per turn, not once per step.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import sqlite3
import threading
import uuid
from collections.abc import Callable, Generator, Iterable
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any, Literal

import orjson
from filelock import FileLock
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints

from local_runtime.persistence.files.jsonl import replace_jsonl_dicts
from local_runtime.runtime.cancellation import run_blocking

RecoveryState = Literal[
    "ready",
    "sending",
    "waiting_for_connection",
    "retry_wait",
    "switching_model",
    "model_completed",
    "completed",
    "cancelled",
    "failed",
    "superseded",
]
logger = logging.getLogger(__name__)
TERMINAL_STATES = frozenset({"completed", "cancelled", "failed", "superseded"})
PENDING_STATES = frozenset({"ready", "sending", "waiting_for_connection", "retry_wait", "switching_model"})
ModelId = Annotated[str, StringConstraints(strict=True, strip_whitespace=True, min_length=1)]
#: Marks a history revision this runtime computes (orjson, sorted keys; see
#: MessageStore.history_revision). One without it came from an older runtime.
HISTORY_REVISION_PREFIX = "v2:"


class ModelRecoverySettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    automatic_model_fallback: StrictBool = True
    #: Up to two models to switch to, in order. Empty until the user picks them.
    fallback_models: tuple[ModelId, ...] = Field(default=(), max_length=2)

    def models_for_mode(self, *, incognito: bool = False) -> tuple[str, ...]:
        # Incognito and regular chats share gateway model IDs.
        return self.fallback_models


class RecoveryCheckpoint(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: Literal[1] = 1
    request_id: str
    chat_id: str
    workspace_id: str
    user_message_id: str
    llm_id: str
    history_revision: str
    state: RecoveryState = "ready"
    attempts: int = Field(default=0, ge=0, le=5)
    generation: int = Field(default=0, ge=0)
    replay_safe: bool = True
    claimed_by: str | None = None
    endpoint: str | None = None
    next_attempt_at: float = 0
    error_kind: str | None = None
    # Runtime admission authority; None denotes a checkpoint from an older build.
    manager_observation_only: StrictBool | None = None
    payload: dict[str, Any]

    @property
    def recoverable(self) -> bool:
        return self.replay_safe and self.can_send

    @property
    def can_send(self) -> bool:
        return (
            self.state in PENDING_STATES
            and self.attempts < 5
            and (self.replay_safe or self.attempts == 0)
        )


def _use_wal(db: sqlite3.Connection) -> None:
    """Put the recovery database in WAL -- but never at the cost of a turn.

    Changing journal mode needs exclusive access to the database, and
    ``PRAGMA busy_timeout`` does not wait for that the way it waits for a write
    lock. ``_connection`` opens a fresh connection for every read and write, so
    asking on each one turned ordinary contention between concurrent chats into
    ``database is locked`` -- which surfaced to the user as a terminal "Agent
    stream error" on a chat that had done nothing wrong.

    Two changes, both narrow: ask only when the mode is not already what we
    want, and treat a refusal as the preference it is. WAL makes concurrent
    readers cheaper; it is not required for any of this store's guarantees,
    and a database that will not take it (a filesystem without the shared
    memory WAL needs, say) should still be able to record a checkpoint.
    """

    try:
        current = db.execute("PRAGMA journal_mode").fetchone()
        if current and str(current[0]).lower() == "wal":
            return
        db.execute("PRAGMA journal_mode=WAL")
    except sqlite3.OperationalError as exc:
        logger.debug("Recovery database kept its current journal mode: %s", exc)


class RecoveryStore:
    def __init__(self, data_root: Path) -> None:
        self.data_root = data_root
        self.db_path = data_root / "model-recovery.db"
        # One connection, opened on first use and set up once; every call runs
        # in a worker thread, serialized by the lock.
        self._db: sqlite3.Connection | None = None
        self._db_lock = threading.Lock()

    def _settings(self) -> ModelRecoverySettings:
        path = self.data_root / "model-recovery-settings.json"
        try:
            return ModelRecoverySettings.model_validate_json(path.read_text())
        except FileNotFoundError:
            return ModelRecoverySettings()

    async def get_settings(self) -> ModelRecoverySettings:
        return await asyncio.to_thread(self._settings)

    async def get_fallback_enabled(self) -> bool:
        return (await self.get_settings()).automatic_model_fallback

    async def update_settings(self, **changes: Any) -> ModelRecoverySettings:
        def save() -> ModelRecoverySettings:
            self.data_root.mkdir(parents=True, exist_ok=True)
            path = self.data_root / "model-recovery-settings.json"
            with FileLock(str(path) + ".lock", timeout=10):
                settings = ModelRecoverySettings.model_validate({**self._settings().model_dump(), **changes})
                replace_jsonl_dicts(path, [settings.model_dump(mode="json")])
                return settings

        return await asyncio.to_thread(save)

    async def set_fallback_enabled(self, enabled: bool) -> None:
        await self.update_settings(automatic_model_fallback=enabled)

    @contextmanager
    def _connection(self) -> Generator[sqlite3.Connection]:
        with self._db_lock:
            if self._db is None:
                self._db = self._open()
            try:
                yield self._db
            finally:
                if self._db is not None and self._db.in_transaction:
                    self._db.rollback()

    def _open(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.db_path, timeout=10, check_same_thread=False)
        try:
            db.execute("PRAGMA busy_timeout=10000")
            _use_wal(db)
            db.execute("PRAGMA synchronous=FULL")
            db.execute("PRAGMA secure_delete=ON")
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if version > 1:
                raise RuntimeError("Recovery database was created by a newer runtime")
            with db:
                db.execute("CREATE TABLE IF NOT EXISTS recovery_checkpoints "
                           "(chat_id TEXT PRIMARY KEY, metadata TEXT NOT NULL, pending INTEGER NOT NULL)")
                db.execute("CREATE TABLE IF NOT EXISTS recovery_payloads "
                           "(chat_id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
                db.execute("CREATE INDEX IF NOT EXISTS recovery_pending ON recovery_checkpoints(pending)")
                db.execute("CREATE TABLE IF NOT EXISTS recovery_deleted (scope TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(scope,id))")
                # Additive, so the schema version stays 1: a runtime that
                # predates it ignores the table, and only a checkpoint it
                # finds pending from a newer one is unresumable there.
                db.execute("CREATE TABLE IF NOT EXISTS recovery_messages "
                           "(chat_id TEXT NOT NULL, digest TEXT NOT NULL, message BLOB NOT NULL, "
                           "PRIMARY KEY(chat_id, digest))")
                if version == 0:
                    db.execute("PRAGMA user_version=1")
        except BaseException:
            db.close()
            raise
        return db

    def close(self) -> None:
        with self._db_lock:
            if self._db is not None:
                self._db.close()
                self._db = None

    @staticmethod
    def _load(db: sqlite3.Connection, chat_id: str, *, messages: bool = False) -> RecoveryCheckpoint | None:
        """Read a checkpoint; its message history only when ``messages``.

        Without it the payload carries ``message_digests``, which a save keeps
        as they are, so scheduling updates never read or rewrite the history.
        A payload an older runtime wrote holds its ``messages`` inline.
        """
        row = db.execute(
            "SELECT c.metadata, p.payload FROM recovery_checkpoints c "
            "LEFT JOIN recovery_payloads p USING(chat_id) WHERE c.chat_id=?", (chat_id,),
        ).fetchone()
        if row is None:
            return None
        payload = json.loads(row[1]) if row[1] is not None else {}
        if messages and "message_digests" in payload:
            payload["messages"] = RecoveryStore._load_messages(db, chat_id, payload.pop("message_digests"))
        return RecoveryCheckpoint.model_validate({**json.loads(row[0]), "payload": payload})

    @staticmethod
    def _load_messages(db: sqlite3.Connection, chat_id: str, digests: list[str]) -> list[dict[str, Any]]:
        stored = dict(db.execute(
            "SELECT digest, message FROM recovery_messages WHERE chat_id=?", (chat_id,),
        ).fetchall())
        try:
            return [orjson.loads(stored[digest]) for digest in digests]
        except KeyError:
            raise ValueError(f"Model checkpoint for chat {chat_id} is missing stored history") from None

    @staticmethod
    def _store_messages(db: sqlite3.Connection, chat_id: str, messages: list[dict[str, Any]]) -> list[str]:
        """Write the messages not stored yet and drop those no longer referenced."""
        encoded = [orjson.dumps(message, option=orjson.OPT_SORT_KEYS) for message in messages]
        digests = [hashlib.sha256(data).hexdigest() for data in encoded]
        existing = {digest for (digest,) in db.execute(
            "SELECT digest FROM recovery_messages WHERE chat_id=?", (chat_id,),
        )}
        new = {digest: data for digest, data in zip(digests, encoded, strict=True) if digest not in existing}
        db.executemany(
            "INSERT INTO recovery_messages VALUES (?, ?, ?)",
            [(chat_id, digest, data) for digest, data in new.items()],
        )
        db.executemany(
            "DELETE FROM recovery_messages WHERE chat_id=? AND digest=?",
            [(chat_id, digest) for digest in existing.difference(digests)],
        )
        return digests

    @staticmethod
    def _save(db: sqlite3.Connection, current: RecoveryCheckpoint | None, updated: RecoveryCheckpoint) -> None:
        metadata = updated.model_dump(exclude={"payload"})
        db.execute(
            "INSERT INTO recovery_checkpoints VALUES (?, ?, ?) "
            "ON CONFLICT(chat_id) DO UPDATE SET metadata=excluded.metadata, pending=excluded.pending",
            (updated.chat_id, json.dumps(metadata), int(updated.recoverable)),
        )
        if updated.state not in PENDING_STATES:
            db.execute("DELETE FROM recovery_payloads WHERE chat_id=?", (updated.chat_id,))
            # A completed model step keeps its history for the turn's next
            # step to reuse; a finished turn's goes.
            if updated.state in TERMINAL_STATES:
                db.execute("DELETE FROM recovery_messages WHERE chat_id=?", (updated.chat_id,))
            updated.payload = {}
            return
        stored = dict(updated.payload)
        if "messages" in stored:
            stored["message_digests"] = RecoveryStore._store_messages(
                db, updated.chat_id, stored.pop("messages"),
            )
        if current is None or current.payload != stored:
            db.execute(
                "INSERT INTO recovery_payloads VALUES (?, ?) "
                "ON CONFLICT(chat_id) DO UPDATE SET payload=excluded.payload",
                (updated.chat_id, json.dumps(stored)),
            )

    async def _delete(self, scope: str, identifier: str) -> None:
        def remove() -> None:
            with self._connection() as db, db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("INSERT OR IGNORE INTO recovery_deleted VALUES (?, ?)", (scope, identifier))
                if scope == "chat":
                    ids = [(identifier,)]
                else:
                    ids = db.execute("SELECT chat_id FROM recovery_checkpoints WHERE json_extract(metadata, '$.workspace_id')=?", (identifier,)).fetchall()
                db.executemany("DELETE FROM recovery_payloads WHERE chat_id=?", ids)
                db.executemany("DELETE FROM recovery_messages WHERE chat_id=?", ids)
                db.executemany("DELETE FROM recovery_checkpoints WHERE chat_id=?", ids)
        await asyncio.to_thread(remove)

    async def delete_chat(self, chat_id: str) -> None:
        await self._delete("chat", chat_id)

    async def restore_chat(self, chat_id: str) -> None:
        """Permit fresh requests for a restored chat without reviving old work."""
        def restore() -> None:
            with self._connection() as db, db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("DELETE FROM recovery_deleted WHERE scope='chat' AND id=?", (chat_id,))
        await asyncio.to_thread(restore)

    async def delete_workspace(self, workspace_id: str) -> None:
        await self._delete("workspace", workspace_id)

    async def reassign_workspace(self, source_id: str, target_id: str) -> int:
        """Follow chats refiled from ``source_id`` to ``target_id``, before the
        source is deleted (which drops every checkpoint still naming it)."""
        def move() -> int:
            with self._connection() as db, db:
                db.execute("BEGIN IMMEDIATE")
                return db.execute(
                    "UPDATE recovery_checkpoints SET metadata=json_set(metadata, '$.workspace_id', ?) "
                    "WHERE json_extract(metadata, '$.workspace_id')=?",
                    (target_id, source_id),
                ).rowcount
        return await asyncio.to_thread(move)

    async def get(self, chat_id: str) -> RecoveryCheckpoint | None:
        """The chat's checkpoint with its full message history."""
        def read() -> RecoveryCheckpoint | None:
            with self._connection() as db:
                return self._load(db, chat_id, messages=True)
        return await asyncio.to_thread(read)

    async def _mutate(self, chat_id: str, transform: Callable[[RecoveryCheckpoint | None], RecoveryCheckpoint | None], *, messages: bool = False) -> RecoveryCheckpoint | None:
        """Apply ``transform`` to the stored checkpoint in one transaction.

        ``messages`` loads the history for transforms that return it; the
        others see ``message_digests`` and leave the history untouched.
        """
        def write() -> RecoveryCheckpoint | None:
            with self._connection() as db, db:
                db.execute("BEGIN IMMEDIATE")
                current = self._load(db, chat_id, messages=messages)
                updated = transform(current)
                if updated is None:
                    return None
                # Re-validate the scheduling fields; the payload is carried
                # over as is rather than deep-copied through model_dump.
                payload = updated.payload
                updated = RecoveryCheckpoint.model_validate({
                    **updated.model_dump(exclude={"payload"}), "payload": {},
                    "generation": (current.generation if current else 0) + 1,
                })
                updated.payload = payload
                if db.execute("SELECT 1 FROM recovery_deleted WHERE (scope='chat' AND id=?) OR (scope='workspace' AND id=?)", (chat_id, updated.workspace_id)).fetchone():
                    raise ValueError("Recovery target was deleted")
                self._save(db, current, updated)
                return updated

        # A cancelled caller still waits for the write: it must be published
        # before the caller retires the request, or it could resurrect a
        # cancelled turn after the stop handler has already returned.
        return await run_blocking(write)

    async def create(self, checkpoint: RecoveryCheckpoint) -> RecoveryCheckpoint:
        result = await self._mutate(checkpoint.chat_id, lambda _: checkpoint)
        assert result is not None
        return result

    async def update(self, chat_id: str, request_id: str, **changes: Any) -> RecoveryCheckpoint | None:
        def update(current: RecoveryCheckpoint | None) -> RecoveryCheckpoint | None:
            if (
                current is None
                or current.request_id != request_id
                or current.state in TERMINAL_STATES
            ):
                return None
            payload = changes.pop("payload", current.payload)
            updated = RecoveryCheckpoint.model_validate(
                {**current.model_dump(exclude={"payload"}), **changes, "payload": {}},
            )
            updated.payload = payload
            return updated

        return await self._mutate(chat_id, update)

    async def rebase_history(
        self, chat_id: str, request_id: str, *, previous: str, current: str,
    ) -> RecoveryCheckpoint | None:
        """Follow the owning turn's own history write, such as a compaction.

        Only a pending checkpoint still at ``previous`` moves. A write by anyone
        else before it leaves the checkpoint stale, so the revision guard still
        aborts recovery.
        """
        def rebase(record: RecoveryCheckpoint | None) -> RecoveryCheckpoint | None:
            if (
                record is None
                or record.request_id != request_id
                or record.state not in PENDING_STATES
                or record.history_revision != previous
            ):
                return None
            return record.model_copy(update={"history_revision": current})

        return await self._mutate(chat_id, rebase)

    async def claim(self, chat_id: str, request_id: str, owner: str) -> RecoveryCheckpoint | None:
        def claim(current: RecoveryCheckpoint | None) -> RecoveryCheckpoint | None:
            if (
                current is None
                or current.request_id != request_id
                or not current.recoverable
                or current.claimed_by is not None
            ):
                return None
            return current.model_copy(update={"claimed_by": owner})

        return await self._mutate(chat_id, claim)

    async def begin_fallback(
        self, chat_id: str, request_id: str, owner: str, *, observed_transient_failure: bool = False, model_error_reason: str | None = None, eligible_models: list[str] | None = None,
    ) -> RecoveryCheckpoint | None:
        """Atomically start one alternate-model budget, preserving completed work.

        The caller must classify an exhausted transient error or an eligible model
        rejection/rate limit. Cancellation,
        supersession, opaque native tools and a second switch remain forbidden.
        """
        def switch(current: RecoveryCheckpoint | None) -> RecoveryCheckpoint | None:
            settings = self._settings()
            if (
                not settings.automatic_model_fallback
                or current is None or current.request_id != request_id
                or current.claimed_by != owner
                or not (
                    (observed_transient_failure or model_error_reason in {"model_rejected", "rate_limited"}) and current.state in {"sending", "retry_wait", "waiting_for_connection"}
                )
                or (current.attempts != 5 and not (model_error_reason in {"model_rejected", "rate_limited"} and 1 <= current.attempts <= 5)) or not current.replay_safe
                or current.payload.get("fallback_from")
            ):
                return None
            target = next((model for model in settings.models_for_mode(
                incognito=(current.payload.get("composer_preferences") or {}).get("incognito") is True)
                           if model != current.llm_id
                           and (eligible_models is None or model in eligible_models)), None)
            if target is None:
                return None
            preferences = dict(current.payload.get("composer_preferences") or {})
            payload = {
                **current.payload,
                "fallback_from": current.llm_id,
                "fallback_reason": model_error_reason or "unavailable",
                "fallback_source_preferences": preferences,
                "composer_preferences": {**preferences, "llm_id": target},
            }
            payload.pop("model_identity", None)
            return current.model_copy(update={
                "request_id": uuid.uuid4().hex, "llm_id": target,
                "attempts": 0, "state": "switching_model", "endpoint": None,
                "payload": payload,
            })

        # The caller replays the completed part of the turn from the result.
        return await self._mutate(chat_id, switch, messages=True)

    async def reserve_attempt(
        self,
        chat_id: str,
        request_id: str,
        owner: str,
    ) -> RecoveryCheckpoint | None:
        def reserve(current: RecoveryCheckpoint | None) -> RecoveryCheckpoint | None:
            if (
                current is None
                or current.request_id != request_id
                or current.claimed_by != owner
                or not current.can_send
            ):
                return None
            return current.model_copy(
                update={
                    "attempts": current.attempts + 1,
                    "state": "sending",
                }
            )

        return await self._mutate(chat_id, reserve)

    async def defer_for_rate_limit(
        self,
        chat_id: str,
        request_id: str,
        owner: str,
        *,
        resume_at: float,
        rate_limits: list[dict[str, Any]],
    ) -> RecoveryCheckpoint | None:
        """Park a rate-limited request until ``resume_at`` (epoch seconds).

        The send that met the limit is given back: waiting must never use up
        the request's five attempts. A request already parked keeps its count
        and moves to the new time.
        """
        def defer(current: RecoveryCheckpoint | None) -> RecoveryCheckpoint | None:
            if (
                current is None
                or current.request_id != request_id
                or current.claimed_by != owner
                or not current.replay_safe
                or not (
                    (current.state == "sending" and current.attempts >= 1)
                    or current.state == "retry_wait"
                )
            ):
                return None
            return current.model_copy(update={
                "attempts": current.attempts - 1 if current.state == "sending" else current.attempts,
                "state": "retry_wait",
                "next_attempt_at": resume_at,
                "error_kind": "rate_limited",
                "payload": {**current.payload, "rate_limits": rate_limits},
            })

        return await self._mutate(chat_id, defer)

    async def reconcile_startup(self) -> None:
        """Release stale claims under the storage lease without resetting attempts.

        Tool boundaries and terminal records never become resumable.
        """
        def reconcile() -> None:
            with self._connection() as db, db:
                db.execute("BEGIN IMMEDIATE")
                # Never deserialize completed conversations just to restart scheduling.
                states = tuple(PENDING_STATES)
                placeholders = ",".join("?" for _ in states)
                db.execute(f"DELETE FROM recovery_payloads WHERE chat_id IN (SELECT chat_id FROM recovery_checkpoints WHERE json_valid(metadata) AND json_extract(metadata, '$.state') NOT IN ({placeholders}))", states)
                # Only a pending checkpoint can be resumed; any other history
                # (a step that finished before a crash) has no reader left.
                db.execute(f"DELETE FROM recovery_messages WHERE chat_id NOT IN (SELECT chat_id FROM recovery_checkpoints WHERE json_valid(metadata) AND json_extract(metadata, '$.state') IN ({placeholders}))", states)
                for (chat_id,) in db.execute(f"SELECT chat_id FROM recovery_checkpoints WHERE json_valid(metadata) AND json_extract(metadata, '$.state') IN ({placeholders})", states).fetchall():
                    try:
                        record = self._load(db, chat_id)
                    except (ValueError, TypeError):
                        logger.warning("Skipping unreadable model checkpoint for chat %s", chat_id)
                        continue
                    if record is None:  # removed since the query above
                        continue
                    if record.state in PENDING_STATES:
                        updated = record.model_copy(update={
                            "claimed_by": None,
                            "state": record.state if record.recoverable else "failed",
                            "generation": record.generation + 1,
                        })
                        self._save(db, record, updated)
        await asyncio.to_thread(reconcile)

    async def pending(self) -> list[RecoveryCheckpoint]:
        def read() -> list[RecoveryCheckpoint]:
            with self._connection() as db:
                records = []
                for (chat_id,) in db.execute("SELECT chat_id FROM recovery_checkpoints WHERE pending=1").fetchall():
                    try:
                        record = self._load(db, chat_id)
                    except (ValueError, TypeError):
                        logger.warning("Skipping unreadable model checkpoint for chat %s", chat_id)
                        continue
                    if record is not None and record.recoverable:
                        records.append(record)
                return records
        return await asyncio.to_thread(read)


def history_revision(lines: Iterable[dict[str, Any]], *, like: str | None = None) -> str:
    """Fingerprint UI history in the checkpoint's existing version."""
    if like is not None and not like.startswith(HISTORY_REVISION_PREFIX):
        encoded = json.dumps(
            [line for line in lines if line.get("kind") != "model_switch"],
            sort_keys=True, ensure_ascii=False, separators=(",", ":"),
        ).encode()
        return hashlib.sha256(encoded).hexdigest()
    digest = hashlib.sha256(b"[")
    separator = b""
    for line in lines:
        if line.get("kind") == "model_switch":
            continue
        digest.update(separator + orjson.dumps(line, option=orjson.OPT_SORT_KEYS))
        separator = b","
    digest.update(b"]")
    return HISTORY_REVISION_PREFIX + digest.hexdigest()


async def conversation_revision(
    message_store: Any, workspace_id: str, chat_id: str, *, like: str | None = None,
) -> str:
    """Fingerprint durable history, including edits and completed-turn commits.

    ``like`` is a revision stored earlier, to be compared with this one. One
    an older runtime stored has no version prefix and is recomputed that
    runtime's way, so a checkpoint written before an upgrade can still match.
    """
    if like is not None and not like.startswith(HISTORY_REVISION_PREFIX):
        return await _legacy_conversation_revision(message_store, workspace_id, chat_id)
    return await message_store.history_revision(workspace_id=workspace_id, chat_id=chat_id)


async def _legacy_conversation_revision(message_store: Any, workspace_id: str, chat_id: str) -> str:
    lines = await message_store.read_ui_history(workspace_id=workspace_id, chat_id=chat_id)

    return await run_blocking(history_revision, lines, like="legacy")
