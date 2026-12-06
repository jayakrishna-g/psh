"""SQLAlchemy-backed workspace store (table + row model + CRUD)."""

from __future__ import annotations

import builtins
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import delete as sa_delete
from sqlalchemy import or_, select, text
from sqlalchemy import update as sa_update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from local_runtime.persistence.chat.request_recovery import RecoveryStore
from local_runtime.persistence.sql.models import ChatModel, WorkspaceAliasModel, WorkspaceModel
from local_runtime.persistence.sql.results import affected_rows
from local_runtime.schemas.workspace import WorkspaceRow

INTERNAL_WORKSPACE_KEY_PREFIX = "cairnly-internal:"


def _utcnow() -> str:
    return datetime.now(UTC).isoformat()


_NEVER = datetime.min.replace(tzinfo=UTC)


def _instant(value: str | None) -> datetime:
    """A stored ISO timestamp as an aware instant, for ordering by time.

    Not compared as text: chat rows restored from disk keep the timestamp
    they were written with, which may end in ``Z``, carry another offset or
    none at all, and the string order of those is not their time order.
    """
    if not value:
        return _NEVER
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return _NEVER
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _is_internal(key: str | None) -> bool:
    return (key or "").startswith(INTERNAL_WORKSPACE_KEY_PREFIX)


def _is_worktree(row: WorkspaceModel) -> bool:
    return isinstance(row.worktree, dict) and bool(row.worktree)


def identity_key(workspace_key: str | None) -> str:
    """The part of a workspace key that decides which row it registers.

    A project is its folder. Clients key one folder differently (Desktop by
    ``local://`` or an SSH route, other clients by the bare path) and have
    changed formats over time, so any other key is only metadata. Internal
    keys (Daily Brief, the MR cache) keep rows of their own beside a project.
    """
    return workspace_key if workspace_key and _is_internal(workspace_key) else ""


def _project_row(rows: list[WorkspaceModel], workspace_key: str | None) -> WorkspaceModel | None:
    """The row a registration of one folder resolves to.

    Folders registered while the key decided identity can still hold several
    project rows until startup folds them: prefer the exact key, then a managed
    worktree, then the one used most recently.
    """
    key = workspace_key or ""
    if _is_internal(key):
        return next((row for row in rows if row.workspace_key == key), None)
    candidates = [row for row in rows if not _is_internal(row.workspace_key)]
    exact = next((row for row in candidates if (row.workspace_key or "") == key), None)
    if exact is not None:
        return exact
    managed = [row for row in candidates if _is_worktree(row)]
    if len(managed) > 1:
        raise ValueError("Multiple worktree registrations exist at this destination")
    if managed:
        return managed[0]
    return max(candidates, key=lambda row: row.last_accessed_at) if candidates else None


def _to_domain(m: WorkspaceModel) -> WorkspaceRow:
    return WorkspaceRow(
        id=m.id,
        workspace_root=m.workspace_root,
        workspace_key=m.workspace_key,
        worktree=m.worktree if isinstance(m.worktree, dict) else None,
        cwd=m.cwd,
        client_context=m.client_context if isinstance(m.client_context, dict) else {},
        mcp_config_path=m.mcp_config_path,
        created_at=m.created_at,
        updated_at=m.updated_at,
        last_accessed_at=m.last_accessed_at,
    )


class WorkspaceStore:
    """CRUD for the ``workspace`` table via SQLAlchemy."""

    def __init__(
        self,
        session_factory: async_sessionmaker[AsyncSession],
        *,
        recovery_store: RecoveryStore | None = None,
    ) -> None:
        self._session_factory = session_factory
        self._recovery_store = recovery_store

    async def find_registration(self, workspace_root: str, workspace_key: str | None = None) -> WorkspaceRow | None:
        """Resolve a registration without updating it, using the upsert identity rules."""
        root = str(Path(workspace_root).expanduser().resolve())
        async with self._session_factory() as session:
            rows = (await session.scalars(select(WorkspaceModel).where(
                WorkspaceModel.workspace_root == root,
            ))).all()
            row = _project_row(list(rows), workspace_key)
            return _to_domain(row) if row is not None else None

    async def upsert(
        self,
        workspace_root: str,
        *,
        workspace_key: str | None = None,
        cwd: str | None = None,
        client_context: dict[str, Any] | None = None,
        mcp_config_path: str | None = None,
    ) -> WorkspaceRow:
        """Register a folder, or refresh its registration.

        Every non-internal key resolves to the folder's one project row (see
        ``identity_key``) and is stored as the latest client's key. When the
        key decided identity, a client changing its key format minted a fresh,
        empty workspace and left the project's chats on the old one.
        """
        resolved_root = str(Path(workspace_root).expanduser().resolve())
        now = _utcnow()

        async with self._session_factory() as session:
            # Serialize registration with create_worktree, including across
            # processes, so concurrent clients cannot split a folder's ID.
            await session.execute(text("BEGIN IMMEDIATE"))
            result = await session.execute(
                select(WorkspaceModel).where(WorkspaceModel.workspace_root == resolved_root)
            )
            existing = _project_row(list(result.scalars().all()), workspace_key)
            if existing is not None:
                if workspace_key is not None and not _is_worktree(existing):
                    existing.workspace_key = workspace_key
                if cwd is not None:
                    existing.cwd = cwd
                if client_context is not None:
                    manager_name = (existing.client_context or {}).get("manager_workspace_name")
                    existing.client_context = {
                        **({"manager_workspace_name": manager_name} if manager_name else {}),
                        **client_context,
                    }
                if mcp_config_path is not None:
                    existing.mcp_config_path = mcp_config_path
                existing.updated_at = now
                existing.last_accessed_at = now
                await session.commit()
                await session.refresh(existing)
                return _to_domain(existing)

            new_ws = WorkspaceModel(
                id=f"ws_{uuid.uuid4().hex[:12]}",
                workspace_root=resolved_root,
                workspace_key=workspace_key,
                cwd=cwd or resolved_root,
                client_context=client_context or {},
                mcp_config_path=mcp_config_path,
                created_at=now,
                updated_at=now,
                last_accessed_at=now,
            )
            session.add(new_ws)
            await session.commit()
            await session.refresh(new_ws)
            return _to_domain(new_ws)

    async def create_worktree(self, workspace_root: str, metadata: dict[str, Any]) -> WorkspaceRow:
        """Register a newly-created worktree without overwriting a concurrent row.

        The same write transaction used by upsert arbitrates across all keys.
        Lifecycle rollback must resolve an uncertain commit by ID.
        """
        root = str(Path(workspace_root).resolve(strict=True))
        now = _utcnow()
        async with self._session_factory() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            existing = await session.scalar(
                select(WorkspaceModel.id).where(WorkspaceModel.workspace_root == root).limit(1)
            )
            if existing is not None:
                raise ValueError("A Runtime workspace is already registered at the destination")
            row = WorkspaceModel(
                id=f"ws_{uuid.uuid4().hex[:12]}",
                workspace_root=root,
                workspace_key=None,
                cwd=root,
                client_context={},
                worktree=metadata,
                created_at=now,
                updated_at=now,
                last_accessed_at=now,
            )
            session.add(row)
            await session.commit()
            await session.refresh(row)
            return _to_domain(row)

    async def set_worktree(self, workspace_id: str, metadata: dict[str, Any] | None) -> WorkspaceRow:
        """Runtime-only metadata update after Git ownership has been verified."""
        async with self._session_factory() as session:
            result = await session.execute(
                sa_update(WorkspaceModel)
                .where(WorkspaceModel.id == workspace_id)
                .values(worktree=metadata, updated_at=_utcnow())
            )
            if not affected_rows(result):
                raise KeyError(workspace_id)
            await session.commit()
        return await self.get(workspace_id)

    async def get(self, workspace_id: str) -> WorkspaceRow:
        async with self._session_factory() as session:
            result = await session.execute(
                select(WorkspaceModel).where(WorkspaceModel.id == workspace_id)
            )
            ws = result.scalar_one_or_none()
        if ws is None:
            raise KeyError(workspace_id)
        return _to_domain(ws)

    async def get_required(self, workspace_id: str) -> WorkspaceRow:
        """Look up a workspace row or raise a clear error.

        The chat-agent build path uses this — `workspace_id` is a URL path
        param and must point at a registered workspace row.
        """
        try:
            return await self.get(workspace_id)
        except KeyError as exc:
            raise LookupError(
                f"workspace {workspace_id!r} is not registered — POST /api/workspaces first"
            ) from exc

    async def list(self, *, include_internal: bool = False) -> builtins.list[WorkspaceRow]:
        async with self._session_factory() as session:
            stmt = select(WorkspaceModel)
            if not include_internal:
                stmt = stmt.where(
                    or_(
                        WorkspaceModel.workspace_key.is_(None),
                        ~WorkspaceModel.workspace_key.startswith(INTERNAL_WORKSPACE_KEY_PREFIX),
                    )
                )
            result = await session.execute(stmt.order_by(WorkspaceModel.last_accessed_at.desc()))
            return [_to_domain(ws) for ws in result.scalars().all()]

    async def delete(self, workspace_id: str) -> None:
        async with self._session_factory() as session:
            await session.execute(
                sa_delete(WorkspaceModel).where(WorkspaceModel.id == workspace_id)
            )
            # Folded IDs that forwarded here now have nowhere to go; moved_to
            # would answer None for them anyway, so drop the rows rather than
            # keep them forever.
            await session.execute(
                sa_delete(WorkspaceAliasModel).where(WorkspaceAliasModel.target_id == workspace_id)
            )
            await session.commit()

        if self._recovery_store is not None:
            await self._recovery_store.delete_workspace(workspace_id)

    async def duplicate_projects(self) -> builtins.list[builtins.list[WorkspaceRow]]:
        """Folders with more than one project row, most recently used first.

        Left behind while the key decided identity: a client that changed its
        key format registered the same folder again under a fresh ID.

        "Used" counts chat activity, not only registration. Registering is
        what stamps ``last_accessed_at``, and chatting never does, so the row
        a user has been working in all day could otherwise lose to one some
        other client merely registered later, taking the user's chats away
        from the ID their sidebar shows (issue #335).
        """
        async with self._session_factory() as session:
            result = await session.execute(select(WorkspaceModel))
            groups: dict[str, builtins.list[WorkspaceModel]] = {}
            for row in result.scalars().all():
                if not _is_internal(row.workspace_key):
                    groups.setdefault(row.workspace_root, []).append(row)
            duplicates = [rows for rows in groups.values() if len(rows) > 1]
            if not duplicates:
                return []
            # Times are parsed, not compared as text (see _instant), so the
            # newest chat is found here rather than with MAX() in SQL. Only
            # the duplicates' chats are read, and only at startup.
            last_chat: dict[str, datetime] = {}
            chats = await session.execute(
                select(ChatModel.workspace_id, ChatModel.updated_at).where(
                    ChatModel.workspace_id.in_([row.id for rows in duplicates for row in rows])
                )
            )
            for workspace_id, updated_at in chats.all():
                when = _instant(updated_at)
                if when > last_chat.get(workspace_id, _NEVER):
                    last_chat[workspace_id] = when

        def last_used(row: WorkspaceModel) -> tuple[datetime, datetime]:
            used = max(_instant(row.last_accessed_at), last_chat.get(row.id, _NEVER))
            return used, _instant(row.created_at)

        return [
            [_to_domain(row) for row in sorted(rows, key=last_used, reverse=True)]
            for rows in duplicates
        ]

    async def moved_to(self, workspace_id: str) -> str | None:
        """The registered workspace a folded ID now lives in, if any.

        Follows a chain of folds (A into B, later B into C) to the end, and
        answers ``None`` when the end of it has since been removed too.
        """
        seen = {workspace_id}
        current = workspace_id
        async with self._session_factory() as session:
            while True:
                target = await session.scalar(
                    select(WorkspaceAliasModel.target_id).where(
                        WorkspaceAliasModel.source_id == current
                    )
                )
                if target is None or target in seen:
                    break
                seen.add(target)
                current = target
            if current == workspace_id:
                return None
            exists = await session.scalar(
                select(WorkspaceModel.id).where(WorkspaceModel.id == current)
            )
        return current if exists is not None else None

    async def chat_ids(self, workspace_id: str) -> builtins.list[str]:
        """Every chat filed under the workspace, archived ones included."""
        async with self._session_factory() as session:
            result = await session.execute(
                select(ChatModel.id).where(ChatModel.workspace_id == workspace_id)
            )
            return list(result.scalars().all())

    async def fold_into(self, source_id: str, target_id: str) -> int:
        """Refile every chat of ``source_id`` under ``target_id`` and delete the
        source row, in one transaction. Both must register the same folder.

        Only the index moves here: the caller moves the chat folders first, so
        a crash in between leaves the source row in place to retry. Returns the
        number of chats moved.
        """
        if self._recovery_store is not None:
            await self._recovery_store.reassign_workspace(source_id, target_id)
        async with self._session_factory() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            source = await session.get(WorkspaceModel, source_id)
            target = await session.get(WorkspaceModel, target_id)
            if source is None or target is None:
                raise KeyError(source_id if source is None else target_id)
            if source.workspace_root != target.workspace_root:
                raise ValueError("Only registrations of the same folder can be folded together")
            moved = await session.execute(
                sa_update(ChatModel)
                .where(ChatModel.workspace_id == source_id)
                # Keep each chat's own timestamp; onupdate would date them all now.
                .values(workspace_id=target_id, updated_at=ChatModel.updated_at)
            )
            await session.execute(sa_delete(WorkspaceModel).where(WorkspaceModel.id == source_id))
            # Clients may still hold the deleted ID; leave a forwarding address.
            # Earlier folds into the source now forward to the target directly.
            await session.execute(
                sa_update(WorkspaceAliasModel)
                .where(WorkspaceAliasModel.target_id == source_id)
                .values(target_id=target_id)
            )
            await session.merge(WorkspaceAliasModel(source_id=source_id, target_id=target_id))
            target.updated_at = _utcnow()
            await session.commit()

        if self._recovery_store is not None:
            await self._recovery_store.delete_workspace(source_id)
        return affected_rows(moved)

    async def touch(self, workspace_id: str) -> None:
        async with self._session_factory() as session:
            await session.execute(
                sa_update(WorkspaceModel)
                .where(WorkspaceModel.id == workspace_id)
                .values(last_accessed_at=_utcnow())
            )
            await session.commit()
