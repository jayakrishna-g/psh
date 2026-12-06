"""Explicit recovery of file-backed chats missing from SQLite.

The JSONL files are the durable message bodies; SQLite is their searchable
index.  This module deliberately does not run at startup.  Desktop calls it
only from the user-confirmed Settings action.
"""

from __future__ import annotations

import asyncio
import json
import re
import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import orjson
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from cairnly_sdk.chat import normalize_chat_metadata

from local_runtime.composer import normalize_composer_preferences
from local_runtime.persistence.files.file_layout import segment_filename
from local_runtime.persistence.files.segment_publication import pending_segment_path
from local_runtime.persistence.sql.models import (
    ChatModel,
    ChatSegmentModel,
    WorkspaceModel,
)
from local_runtime.persistence.sql.workspace_store import identity_key
from local_runtime.schemas.common import ClientContext

_SEGMENT_NAME_RE = re.compile(r"segment-(\d+)\.jsonl")
_TITLE_LIMIT = 120


class ChatRecoveryStatus(BaseModel):
    """Cheap identity comparison; no message bodies are parsed."""

    in_sync: bool
    filesystem_chat_count: int
    database_chat_count: int
    filesystem_segment_count: int
    database_segment_count: int
    missing_chat_count: int
    missing_segment_count: int
    database_only_chat_count: int
    database_only_segment_count: int
    conflicting_chat_count: int
    unregistered_workspace_chat_count: int


class RecoveryWorkspace(BaseModel):
    """Desktop-owned workspace identity needed to make recovered chats visible."""

    workspace_id: str
    workspace_root: str
    workspace_key: str | None = None


class ChatRecoveryRequest(BaseModel):
    workspaces: list[RecoveryWorkspace] = Field(default_factory=list)


class SkippedChat(BaseModel):
    workspace_id: str
    chat_id: str
    reason: str
    detail: str


class ChatRecoveryResult(BaseModel):
    recovered_workspace_count: int
    recovered_chat_count: int
    recovered_segment_count: int
    skipped_chat_count: int
    skipped_chats: list[SkippedChat] = Field(default_factory=list)
    backup_created: bool
    status: ChatRecoveryStatus


@dataclass(frozen=True, slots=True)
class _FileSegment:
    chat_id: str
    seq: int
    path: Path

    @property
    def name(self) -> str:
        return self.path.name


@dataclass(frozen=True, slots=True)
class _FileChat:
    workspace_id: str
    chat_id: str
    meta_path: Path
    segments: tuple[_FileSegment, ...]


@dataclass(frozen=True, slots=True)
class _FileSnapshot:
    chats: tuple[_FileChat, ...]

    @property
    def chat_identities(self) -> set[tuple[str, str]]:
        return {(chat.workspace_id, chat.chat_id) for chat in self.chats}

    @property
    def segment_identities(self) -> set[tuple[str, str]]:
        return {(segment.chat_id, segment.name) for chat in self.chats for segment in chat.segments}


@dataclass(frozen=True, slots=True)
class _DatabaseSnapshot:
    active_chat_identities: frozenset[tuple[str, str]]
    active_segment_identities: frozenset[tuple[str, str]]
    all_chat_ids: frozenset[str]
    archived_chat_ids: frozenset[str]
    workspace_ids: frozenset[str]
    workspace_client_contexts: dict[str, dict[str, Any]]
    workspace_identities: dict[str, tuple[str, str]]
    workspace_ids_by_identity: dict[tuple[str, str], str]
    segment_sequences: frozenset[tuple[str, int]]


@dataclass(frozen=True, slots=True)
class _PreparedSegment:
    seq: int
    path: str
    first_line_kind: str | None
    context_info: dict[str, Any]
    is_active: int
    created_at: str


@dataclass(frozen=True, slots=True)
class _PreparedWorkspace:
    workspace_id: str
    workspace_root: str
    workspace_key: str | None
    client_context: dict[str, Any]


@dataclass(frozen=True, slots=True)
class _PreparedChat:
    workspace_id: str
    chat_id: str
    title: str | None
    metadata: dict[str, Any]
    extra: dict[str, Any]
    created_at: str
    updated_at: str
    create_chat: bool
    segments: tuple[_PreparedSegment, ...]


class _CandidateError(ValueError):
    def __init__(self, reason: str, detail: str) -> None:
        super().__init__(detail)
        self.reason = reason
        self.detail = detail


class ChatHistoryRecovery:
    """Compare and repair the chat file/SQLite identity indexes on demand."""

    def __init__(
        self,
        *,
        data_root: Path,
        db_path: Path,
        session_factory: async_sessionmaker[AsyncSession],
    ) -> None:
        self._data_root = data_root
        self._db_path = db_path
        self._session_factory = session_factory
        self._lock = asyncio.Lock()

    async def status(
        self,
        *,
        workspaces: list[RecoveryWorkspace] | None = None,
    ) -> ChatRecoveryStatus:
        workspace_ids = (
            {workspace.workspace_id for workspace in workspaces}
            if workspaces is not None
            else None
        )
        files, database = await asyncio.gather(
            asyncio.to_thread(_scan_filesystem, self._data_root, workspace_ids),
            self._database_snapshot(),
        )
        scoped_database = _scope_database(database, workspace_ids)
        return _build_status(
            files,
            scoped_database,
            recoverable_workspace_ids=workspace_ids or set(),
        )

    async def recover(
        self,
        *,
        user_id: str,
        workspaces: list[RecoveryWorkspace] | None = None,
        backup_before_write: bool = True,
    ) -> ChatRecoveryResult:
        """Validate and insert recoverable rows in one explicit batch.

        Existing chat rows and database-only identities are left untouched.
        Invalid candidates are reported and skipped rather than partially
        publishing a chat whose segment set is incomplete.
        """

        async with self._lock:
            workspace_by_id = {
                workspace.workspace_id: workspace for workspace in workspaces or []
            }
            workspace_ids = set(workspace_by_id) if workspaces is not None else None
            files, database = await asyncio.gather(
                asyncio.to_thread(_scan_filesystem, self._data_root, workspace_ids),
                self._database_snapshot(),
            )
            database = _scope_database(database, workspace_ids)
            prepared: list[_PreparedChat] = []
            prepared_workspaces: dict[str, _PreparedWorkspace] = {}
            skipped: list[SkippedChat] = []

            for chat in files.chats:
                if chat.chat_id in database.archived_chat_ids:
                    # Archive is authoritative even if the process crashed
                    # before its best-effort file cleanup completed.
                    continue
                identity = (chat.workspace_id, chat.chat_id)
                create_chat = identity not in database.active_chat_identities
                missing_segments = tuple(
                    segment
                    for segment in chat.segments
                    if (segment.chat_id, segment.name) not in database.active_segment_identities
                )
                if not create_chat and not missing_segments:
                    continue

                recovery_workspace = workspace_by_id.get(chat.workspace_id)
                if recovery_workspace is not None:
                    recovery_identity = _workspace_identity(
                        recovery_workspace.workspace_root,
                        recovery_workspace.workspace_key,
                    )
                    registered_identity = database.workspace_identities.get(
                        chat.workspace_id
                    )
                    if (
                        registered_identity is not None
                        and registered_identity != recovery_identity
                    ):
                        skipped.append(
                            _skipped(
                                chat,
                                "workspace_identity_mismatch",
                                "The saved workspace identity does not match the "
                                "Runtime registration.",
                            )
                        )
                        continue
                    canonical_workspace_id = database.workspace_ids_by_identity.get(
                        recovery_identity
                    )
                    if (
                        chat.workspace_id not in database.workspace_ids
                        and canonical_workspace_id is not None
                        and canonical_workspace_id != chat.workspace_id
                    ):
                        skipped.append(
                            _skipped(
                                chat,
                                "workspace_identity_conflict",
                                "The workspace folder is registered under another "
                                "Runtime workspace ID.",
                            )
                        )
                        continue
                if (
                    chat.workspace_id not in database.workspace_ids
                    and recovery_workspace is None
                ):
                    skipped.append(
                        _skipped(
                            chat,
                            "workspace_not_registered",
                            "The workspace is not registered in SQLite.",
                        )
                    )
                    continue
                if create_chat and chat.chat_id in database.all_chat_ids:
                    skipped.append(
                        _skipped(
                            chat,
                            "chat_id_conflict",
                            "The chat ID already belongs to another database row.",
                        )
                    )
                    continue
                conflicting_sequence = next(
                    (
                        segment.seq
                        for segment in missing_segments
                        if (segment.chat_id, segment.seq) in database.segment_sequences
                    ),
                    None,
                )
                if conflicting_sequence is not None:
                    skipped.append(
                        _skipped(
                            chat,
                            "segment_index_conflict",
                            f"Segment {conflicting_sequence} already has a different indexed path.",
                        )
                    )
                    continue

                pending_workspace = (
                    _prepare_workspace(recovery_workspace)
                    if recovery_workspace is not None
                    and chat.workspace_id not in database.workspace_ids
                    else None
                )
                workspace_client_context = database.workspace_client_contexts.get(
                    chat.workspace_id,
                    pending_workspace.client_context if pending_workspace else {},
                )
                try:
                    prepared_chat = await asyncio.to_thread(
                        _prepare_chat,
                        chat,
                        create_chat=create_chat,
                        segments=chat.segments if create_chat else missing_segments,
                        workspace_client_context=workspace_client_context,
                    )
                except _CandidateError as exc:
                    skipped.append(_skipped(chat, exc.reason, exc.detail))
                    continue
                prepared.append(prepared_chat)
                if pending_workspace is not None:
                    prepared_workspaces[chat.workspace_id] = pending_workspace

            expected_inserts = sum(
                (1 if candidate.create_chat else 0) + len(candidate.segments)
                for candidate in prepared
            ) + len(prepared_workspaces)
            if expected_inserts == 0:
                return ChatRecoveryResult(
                    recovered_workspace_count=0,
                    recovered_chat_count=0,
                    recovered_segment_count=0,
                    skipped_chat_count=len(skipped),
                    skipped_chats=skipped,
                    backup_created=False,
                    status=_build_status(
                        files,
                        database,
                        recoverable_workspace_ids=set(workspace_by_id),
                    ),
                )

            if backup_before_write:
                await asyncio.to_thread(_backup_database, self._db_path)
            recovered_workspaces, recovered_chats, recovered_segments = await self._insert_batch(
                list(prepared_workspaces.values()),
                prepared,
                user_id=user_id,
            )
            final_status = await self.status(workspaces=workspaces)
            return ChatRecoveryResult(
                recovered_workspace_count=recovered_workspaces,
                recovered_chat_count=recovered_chats,
                recovered_segment_count=recovered_segments,
                skipped_chat_count=len(skipped),
                skipped_chats=skipped,
                backup_created=backup_before_write,
                status=final_status,
            )

    async def _database_snapshot(self) -> _DatabaseSnapshot:
        async with self._session_factory() as session:
            chat_rows = (
                await session.execute(
                    select(ChatModel.id, ChatModel.workspace_id, ChatModel.status)
                )
            ).all()
            segment_rows = (
                await session.execute(
                    select(
                        ChatSegmentModel.chat_id,
                        ChatSegmentModel.seq,
                        ChatSegmentModel.path,
                        ChatModel.status,
                    ).join(ChatModel, ChatModel.id == ChatSegmentModel.chat_id)
                )
            ).all()
            workspace_rows = (
                await session.execute(
                    select(
                        WorkspaceModel.id,
                        WorkspaceModel.workspace_root,
                        WorkspaceModel.workspace_key,
                        WorkspaceModel.client_context,
                    )
                )
            ).all()

        active_chats = frozenset(
            (str(row.workspace_id), str(row.id))
            for row in chat_rows
            if row.status != "archived" and row.workspace_id
        )
        active_segments = frozenset(
            (str(row.chat_id), str(row.path)) for row in segment_rows if row.status != "archived"
        )
        return _DatabaseSnapshot(
            active_chat_identities=active_chats,
            active_segment_identities=active_segments,
            all_chat_ids=frozenset(str(row.id) for row in chat_rows),
            archived_chat_ids=frozenset(
                str(row.id) for row in chat_rows if row.status == "archived"
            ),
            workspace_ids=frozenset(str(row.id) for row in workspace_rows),
            workspace_client_contexts={
                str(row.id): dict(row.client_context)
                if isinstance(row.client_context, dict)
                else {}
                for row in workspace_rows
            },
            workspace_identities={
                str(row.id): _workspace_identity(row.workspace_root, row.workspace_key)
                for row in workspace_rows
            },
            workspace_ids_by_identity={
                _workspace_identity(row.workspace_root, row.workspace_key): str(row.id)
                for row in workspace_rows
            },
            segment_sequences=frozenset((str(row.chat_id), int(row.seq)) for row in segment_rows),
        )

    async def _insert_batch(
        self,
        workspaces: list[_PreparedWorkspace],
        prepared: list[_PreparedChat],
        *,
        user_id: str,
    ) -> tuple[int, int, int]:
        recovered_workspaces = 0
        recovered_chats = 0
        recovered_segments = 0
        async with self._session_factory() as session:
            existing_chat_ids = frozenset(
                str(value) for value in (await session.execute(select(ChatModel.id))).scalars()
            )
            existing_segments = frozenset(
                (str(row.chat_id), int(row.seq))
                for row in (
                    await session.execute(select(ChatSegmentModel.chat_id, ChatSegmentModel.seq))
                ).all()
            )

            published_chat_ids = set(existing_chat_ids)
            published_segments = set(existing_segments)
            existing_workspace_ids = {
                str(value)
                for value in (
                    await session.execute(select(WorkspaceModel.id))
                ).scalars()
            }
            now = datetime.now(UTC).isoformat()
            for workspace in workspaces:
                if workspace.workspace_id in existing_workspace_ids:
                    continue
                session.add(
                    WorkspaceModel(
                        id=workspace.workspace_id,
                        workspace_root=workspace.workspace_root,
                        workspace_key=workspace.workspace_key,
                        cwd=workspace.workspace_root,
                        client_context=workspace.client_context,
                        mcp_config_path=str(
                            Path(workspace.workspace_root) / ".cairnly" / "mcp.json"
                        ),
                        created_at=now,
                        updated_at=now,
                        last_accessed_at=now,
                    )
                )
                existing_workspace_ids.add(workspace.workspace_id)
                recovered_workspaces += 1
            for candidate in prepared:
                if candidate.create_chat:
                    if candidate.chat_id in published_chat_ids:
                        continue
                    session.add(
                        ChatModel(
                            id=candidate.chat_id,
                            user_id=user_id,
                            workspace_id=candidate.workspace_id,
                            title=candidate.title,
                            status="active",
                            is_pinned=0,
                            metadata_=candidate.metadata,
                            extra=candidate.extra,
                            created_at=candidate.created_at,
                            updated_at=candidate.updated_at,
                        )
                    )
                    published_chat_ids.add(candidate.chat_id)
                    recovered_chats += 1

                if candidate.chat_id not in published_chat_ids:
                    continue
                activating_new_segment = any(
                    segment.is_active == 1
                    and (candidate.chat_id, segment.seq) not in published_segments
                    for segment in candidate.segments
                )
                if activating_new_segment:
                    await session.execute(
                        update(ChatSegmentModel)
                        .where(ChatSegmentModel.chat_id == candidate.chat_id)
                        .values(is_active=0)
                    )
                for segment in candidate.segments:
                    key = (candidate.chat_id, segment.seq)
                    if key in published_segments:
                        continue
                    session.add(
                        ChatSegmentModel(
                            chat_id=candidate.chat_id,
                            seq=segment.seq,
                            path=segment.path,
                            first_line_kind=segment.first_line_kind,
                            context_info=segment.context_info,
                            is_active=segment.is_active,
                            created_at=segment.created_at,
                        )
                    )
                    published_segments.add(key)
                    recovered_segments += 1
            await session.commit()
        return recovered_workspaces, recovered_chats, recovered_segments


def _scan_filesystem(
    data_root: Path,
    workspace_ids: set[str] | None = None,
) -> _FileSnapshot:
    workspaces_root = data_root / "workspaces"
    if not workspaces_root.is_dir():
        return _FileSnapshot(chats=())

    chats: list[_FileChat] = []
    for workspace_dir in sorted(workspaces_root.iterdir(), key=lambda path: path.name):
        if workspace_ids is not None and workspace_dir.name not in workspace_ids:
            continue
        chats_root = workspace_dir / "chats"
        if not workspace_dir.is_dir() or not chats_root.is_dir():
            continue
        for chat_dir in sorted(chats_root.iterdir(), key=lambda path: path.name):
            meta_path = chat_dir / "meta.json"
            if not chat_dir.is_dir() or not meta_path.is_file():
                continue
            segments: list[_FileSegment] = []
            for path in chat_dir.iterdir():
                match = _SEGMENT_NAME_RE.fullmatch(path.name)
                if path.is_file() and match and not pending_segment_path(path).exists():
                    segments.append(
                        _FileSegment(
                            chat_id=chat_dir.name,
                            seq=int(match.group(1)),
                            path=path,
                        )
                    )
            segments.sort(key=lambda segment: segment.seq)
            chats.append(
                _FileChat(
                    workspace_id=workspace_dir.name,
                    chat_id=chat_dir.name,
                    meta_path=meta_path,
                    segments=tuple(segments),
                )
            )
    return _FileSnapshot(chats=tuple(chats))


def _scope_database(
    database: _DatabaseSnapshot,
    workspace_ids: set[str] | None,
) -> _DatabaseSnapshot:
    if workspace_ids is None:
        return database
    active_chats = frozenset(
        identity
        for identity in database.active_chat_identities
        if identity[0] in workspace_ids
    )
    active_chat_ids = {chat_id for _, chat_id in active_chats}
    return _DatabaseSnapshot(
        active_chat_identities=active_chats,
        active_segment_identities=frozenset(
            identity
            for identity in database.active_segment_identities
            if identity[0] in active_chat_ids
        ),
        all_chat_ids=database.all_chat_ids,
        archived_chat_ids=database.archived_chat_ids,
        workspace_ids=database.workspace_ids,
        workspace_client_contexts=database.workspace_client_contexts,
        workspace_identities=database.workspace_identities,
        workspace_ids_by_identity=database.workspace_ids_by_identity,
        segment_sequences=database.segment_sequences,
    )


def _build_status(
    files: _FileSnapshot,
    database: _DatabaseSnapshot,
    *,
    recoverable_workspace_ids: set[str] | None = None,
) -> ChatRecoveryStatus:
    file_chats = {
        identity
        for identity in files.chat_identities
        if identity[1] not in database.archived_chat_ids
    }
    active_file_chat_ids = {chat_id for _, chat_id in file_chats}
    file_segments = {
        identity
        for identity in files.segment_identities
        if identity[0] in active_file_chat_ids
    }
    database_chats = set(database.active_chat_identities)
    database_segments = set(database.active_segment_identities)
    missing_chats = file_chats - database_chats
    database_only_chats = database_chats - file_chats
    missing_segments = file_segments - database_segments
    database_only_segments = database_segments - file_segments
    conflicting_chats = {
        identity for identity in missing_chats if identity[1] in database.all_chat_ids
    }
    available_workspace_ids = database.workspace_ids | frozenset(
        recoverable_workspace_ids or set()
    )
    unregistered = {
        identity
        for identity in missing_chats
        if identity[0] not in available_workspace_ids
    }
    return ChatRecoveryStatus(
        in_sync=not (
            missing_chats or database_only_chats or missing_segments or database_only_segments
        ),
        filesystem_chat_count=len(file_chats),
        database_chat_count=len(database_chats),
        filesystem_segment_count=len(file_segments),
        database_segment_count=len(database_segments),
        missing_chat_count=len(missing_chats),
        missing_segment_count=len(missing_segments),
        database_only_chat_count=len(database_only_chats),
        database_only_segment_count=len(database_only_segments),
        conflicting_chat_count=len(conflicting_chats),
        unregistered_workspace_chat_count=len(unregistered),
    )


def _prepare_workspace(workspace: RecoveryWorkspace) -> _PreparedWorkspace:
    workspace_root, _ = _workspace_identity(
        workspace.workspace_root,
        workspace.workspace_key,
    )
    return _PreparedWorkspace(
        workspace_id=workspace.workspace_id,
        workspace_root=workspace_root,
        workspace_key=workspace.workspace_key,
        client_context={
            "host_client": "desktop",
            "client_name": "Cairnly Desktop",
        },
    )


def _prepare_chat(
    chat: _FileChat,
    *,
    create_chat: bool,
    segments: tuple[_FileSegment, ...],
    workspace_client_context: dict[str, Any],
) -> _PreparedChat:
    try:
        raw_meta = json.loads(chat.meta_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise _CandidateError("invalid_metadata", f"meta.json could not be read: {exc}") from exc
    if not isinstance(raw_meta, dict):
        raise _CandidateError("invalid_metadata", "meta.json must contain a JSON object.")
    if raw_meta.get("chat_id") not in (None, chat.chat_id):
        raise _CandidateError("metadata_identity_mismatch", "meta.json has a different chat_id.")
    if raw_meta.get("workspace_id") not in (None, chat.workspace_id):
        raise _CandidateError(
            "metadata_identity_mismatch", "meta.json has a different workspace_id."
        )
    if create_chat and not chat.segments:
        raise _CandidateError("missing_segments", "The chat has no segment files to recover.")

    highest_seq = max((segment.seq for segment in chat.segments), default=0)
    parsed_segments: list[tuple[_FileSegment, list[dict[str, Any]]]] = []
    for segment in segments:
        parsed_segments.append(
            (
                segment,
                _read_verified_segment(
                    segment.path,
                    allow_partial_tail=segment.seq == highest_seq,
                ),
            )
        )

    all_lines = [line for _, lines in parsed_segments for line in lines] if create_chat else []
    created_fallback = _mtime_iso(chat.meta_path)
    created_at = _valid_iso(raw_meta.get("created_at")) or created_fallback
    updated_at = _valid_iso(raw_meta.get("updated_at")) or created_at
    latest_model = _latest_model(raw_meta)
    preferences = normalize_composer_preferences(
        {
            "llm_id": latest_model.get("llm_id") if latest_model else None,
            "mode": latest_model.get("harness_mode") if latest_model else None,
        }
    )
    try:
        client_context = ClientContext.model_validate(
            {"host_client": "other", **workspace_client_context}
        )
    except (TypeError, ValueError):
        client_context = ClientContext()
    metadata = normalize_chat_metadata(
        chat.chat_id,
        {
            "composer_preferences": preferences.model_dump(mode="python"),
            "platform": client_context.host_client,
        },
    )
    extra = {
        "client_context": client_context.model_dump(mode="python"),
        "recovered_from_files": True,
    }
    context = {
        "tokens": _nonnegative_int(raw_meta.get("context_tokens_estimate")),
        "context_window": None,
        "llm_id": latest_model.get("llm_id") if latest_model else None,
        "harness_mode": latest_model.get("harness_mode") if latest_model else None,
        "source": "chat_history_recovery",
        "updated_at": updated_at,
    }
    prepared_segments = tuple(
        _PreparedSegment(
            seq=segment.seq,
            path=segment_filename(segment.seq),
            first_line_kind=(lines[0].get("kind") if lines else "turn_meta"),
            context_info=dict(context),
            is_active=int(segment.seq == highest_seq),
            created_at=(_valid_iso(lines[0].get("ts")) if lines else None) or created_at,
        )
        for segment, lines in parsed_segments
    )
    return _PreparedChat(
        workspace_id=chat.workspace_id,
        chat_id=chat.chat_id,
        title=_infer_title(all_lines) if create_chat else None,
        metadata=metadata,
        extra=extra,
        created_at=created_at,
        updated_at=updated_at,
        create_chat=create_chat,
        segments=prepared_segments,
    )


def _read_verified_segment(
    path: Path,
    *,
    allow_partial_tail: bool,
) -> list[dict[str, Any]]:
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise _CandidateError("invalid_segment", f"{path.name} could not be read: {exc}") from exc
    rows: list[dict[str, Any]] = []
    lines = raw.splitlines(keepends=True)
    for index, line in enumerate(lines):
        stripped = line.strip()
        if not stripped:
            continue
        try:
            value = orjson.loads(stripped)
        except orjson.JSONDecodeError as exc:
            is_partial_tail = (
                allow_partial_tail
                and index == len(lines) - 1
                and not raw.endswith((b"\n", b"\r"))
            )
            if is_partial_tail:
                break
            raise _CandidateError("invalid_segment", f"{path.name} contains invalid JSON.") from exc
        if not isinstance(value, dict) or not isinstance(value.get("kind"), str):
            raise _CandidateError(
                "invalid_segment",
                f"{path.name} contains a row without a string kind.",
            )
        rows.append(value)
    return rows


def _latest_model(raw_meta: dict[str, Any]) -> dict[str, Any] | None:
    history = raw_meta.get("model_history")
    if not isinstance(history, list):
        return None
    return next((entry for entry in reversed(history) if isinstance(entry, dict)), None)


def _workspace_identity(
    workspace_root: Any,
    workspace_key: Any,
) -> tuple[str, str]:
    """Folder plus internal key: what ``WorkspaceStore.upsert`` resolves by."""
    normalized_root = str(Path(str(workspace_root)).expanduser().resolve())
    return normalized_root, identity_key(str(workspace_key) if workspace_key else None)


def _infer_title(lines: list[dict[str, Any]]) -> str | None:
    for line in lines:
        if line.get("kind") != "model_message":
            continue
        payload = line.get("payload")
        if not isinstance(payload, dict):
            continue
        parts = payload.get("parts")
        if not isinstance(parts, list):
            continue
        for part in parts:
            if not isinstance(part, dict) or part.get("part_kind") != "user-prompt":
                continue
            text = _content_text(part.get("content"))
            if text:
                compact = " ".join(text.split())
                return compact[:_TITLE_LIMIT].rstrip() or None
    return None


def _content_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return " ".join(filter(None, (_content_text(item) for item in value)))
    if isinstance(value, dict):
        for key in ("text", "content"):
            if key in value:
                return _content_text(value[key])
    return ""


def _valid_iso(value: Any) -> str | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return value


def _nonnegative_int(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError, OverflowError):
        return 0


def _mtime_iso(path: Path) -> str:
    try:
        timestamp = path.stat().st_mtime
    except OSError:
        return datetime.now(UTC).isoformat()
    return datetime.fromtimestamp(timestamp, tz=UTC).isoformat()


def _backup_database(db_path: Path) -> Path:
    timestamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    backup_path = db_path.with_name(f"{db_path.name}.pre-chat-recovery-{timestamp}.bak")
    with sqlite3.connect(db_path) as source, sqlite3.connect(backup_path) as destination:
        source.backup(destination)
        check = destination.execute("PRAGMA quick_check").fetchone()
        if check != ("ok",):
            raise RuntimeError(f"Chat recovery backup failed validation: {check!r}")
    return backup_path


def _skipped(chat: _FileChat, reason: str, detail: str) -> SkippedChat:
    return SkippedChat(
        workspace_id=chat.workspace_id,
        chat_id=chat.chat_id,
        reason=reason,
        detail=detail,
    )


__all__ = [
    "ChatHistoryRecovery",
    "ChatRecoveryRequest",
    "ChatRecoveryResult",
    "ChatRecoveryStatus",
    "RecoveryWorkspace",
    "SkippedChat",
]
