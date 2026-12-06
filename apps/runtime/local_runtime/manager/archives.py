"""Recoverable workspace visibility and navigation, independent of model turns.

The workspace, chats and checkout remain authoritative in their existing stores.
Each user-scoped marker also holds the navigation intent in the same transaction,
so an interrupted action remains discoverable and restorable after restart.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from contextlib import nullcontext
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

from sqlalchemy import select

from local_runtime.chat.links import chat_url
from local_runtime.manager.context import MANAGER_CHAT_PREFIX
from local_runtime.manager.desktop_metadata import desktop_metadata
from local_runtime.persistence.sql.models import ChatModel, RuntimeMetadataModel
from local_runtime.runtime.cancellation import join_owned_task

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

    from local_runtime.chat.sessions import SessionManager
    from local_runtime.manager.service import ManagerService
    from local_runtime.schemas.workspace import WorkspaceCreateRequest, WorkspaceRow


class _ArchiveReader(Protocol):
    @property
    def session_factory(self) -> async_sessionmaker[AsyncSession]: ...


def _prefix(user_id: str) -> str:
    return "workspace-archive:" + hashlib.sha256(user_id.encode()).hexdigest() + ":"


class WorkspaceArchiveConflict(ValueError):
    """A pending Desktop restore no longer matches the current archive intent."""

    code = "workspace_archive_conflict"


class WorkspaceArchived(WorkspaceArchiveConflict):
    """An ordinary registration reached an archived project; only an explicit open restores it."""

    code = "workspace_archived"


def _key(user_id: str, workspace_id: str) -> str:
    return _prefix(user_id) + hashlib.sha256(workspace_id.encode()).hexdigest()


async def _read_state(runtime: _ArchiveReader, user_id: str, workspace_id: str) -> dict | None:
    async with runtime.session_factory() as session:
        row = await session.get(RuntimeMetadataModel, _key(user_id, workspace_id))
        return json.loads(row.value) if row else None


async def workspace_archived(runtime: _ArchiveReader, user_id: str, workspace_id: str) -> bool:
    """Internal admission check; callers supply their already authenticated actor."""
    state = await _read_state(runtime, user_id, workspace_id)
    return bool(state and state["deleted"])


async def archive_state(service: ManagerService, user_id: str, workspace_id: str) -> dict:
    """Read an owned registration's visibility revision independently of the feature."""
    async with service.runtime.workspace_lifecycle_lock(workspace_id):
        # Visibility is scoped to this actor. Shared folders can be reopened by
        # Desktop without granting management access to another user's chats.
        await service._workspace(user_id, workspace_id, allow_archived=True, require_feature=False)
        state = await _read_state(service.runtime, user_id, workspace_id)
        await service._require_identity(user_id)
        return {
            "workspace_id": workspace_id, "archived": bool(state and state["deleted"]),
            "updated_at": state["updated_at"] if state else None,
        }


async def register_workspace(service: ManagerService, user_id: str, body: WorkspaceCreateRequest) -> WorkspaceRow:
    """Validate archived registrations before changing config, then explicitly restore.

    Path registration and existing workspace admission share bounded locks. The
    marker is cleared only after the same row was successfully registered.
    """
    runtime = service.runtime
    root = str(Path(body.workspace_root).expanduser().resolve())
    async with runtime.workspace_lifecycle_lock("registration:" + root):
        await service._require_identity(user_id)
        target = await runtime.workspace_store.find_registration(root, body.workspace_key)
        async with (runtime.workspace_lifecycle_lock(target.id) if target else nullcontext()):
            state = await _read_state(runtime, user_id, target.id) if target else None
            archived = bool(state and state["deleted"])
            restoring = archived and body.restore_archived
            conditional = "expected_archive_updated_at" in body.model_fields_set
            if target and (archived or conditional or body.restore_archived):
                target = await service._workspace(user_id, target.id, allow_archived=True, require_feature=False)
            if conditional and body.expected_archive_updated_at != (state["updated_at"] if state else None):
                raise WorkspaceArchiveConflict("Project archive state changed; refresh the recycle bin and try again")
            if archived and not body.restore_archived:
                raise WorkspaceArchived("Workspace is archived; restore it from the recycle bin first")
            if restoring and target is not None:
                if not await asyncio.to_thread(Path(root).is_dir):
                    raise ValueError("Project folder is missing; restore it on disk first")
                from local_runtime.manager.worktrees import ForeignCheckout, validate_restore_target
                try:
                    await asyncio.to_thread(validate_restore_target, target)
                except ForeignCheckout:
                    # Someone recreated this path. Open it as an ordinary project
                    # instead of leaving it unopenable; stale managed provenance
                    # must never let Cairnly remove a checkout it did not create.
                    target = await runtime.workspace_store.set_worktree(target.id, None)
            await service._require_identity(user_id)
            row = await runtime.workspace_store.upsert(
                body.workspace_root, workspace_key=body.workspace_key, cwd=body.cwd,
                client_context=body.client_context, mcp_config_path=body.mcp_config_path,
            )
            if restoring and target is not None:
                if row.id != target.id:
                    raise ValueError("Workspace identity changed during restoration")
                await service._workspace(user_id, row.id, allow_archived=True, require_feature=False)
                await write_state(service, user_id, row, False)
            return row


async def workspace_states(service: ManagerService, user_id: str) -> dict[str, dict]:
    await service._require_identity(user_id)
    async with service.runtime.session_factory() as session:
        rows = (await session.scalars(select(RuntimeMetadataModel).where(
            RuntimeMetadataModel.key.startswith(_prefix(user_id))
        ))).all()
    return {value["id"]: value for row in rows if (value := json.loads(row.value))}


async def write_state(service: ManagerService, user_id: str, row: WorkspaceRow, archived: bool, *, retiring: bool = False) -> dict:
    key = _key(user_id, row.id)
    async with service.runtime.session_factory() as session:
        marker = await session.get(RuntimeMetadataModel, key)
        # A fresh explicit intent supersedes pending restores even when visibility
        # is unchanged. Action receipts replay without reaching this write again.
        value = {
            "id": row.id, "workspace_root": row.workspace_root,
            "name": row.client_context.get("manager_workspace_name")
            or (row.worktree or {}).get("workspaceName") or Path(row.workspace_root).name,
            "deleted": archived, "updated_at": datetime.now(UTC).isoformat(),
        }
        if retiring:
            # Admission stays closed. Listings wait only while the removal
            # request is alive; after interruption this is a restorable archive.
            value["retiring"] = True
        if marker is None:
            marker = RuntimeMetadataModel(key=key)
            session.add(marker)
        marker.value = json.dumps(value)
        marker.updated_at = value["updated_at"]
        await session.commit()
    return value


async def retire_workspace(
    service: ManagerService, user_id: str, workspace_id: str, *, force: bool, timeout: float = 5.0,
) -> dict:
    async with service.runtime.workspace_retirement(user_id, workspace_id):
        return await _retire_workspace(service, user_id, workspace_id, force=force, timeout=timeout)


async def _retire_workspace(
    service: ManagerService, user_id: str, workspace_id: str, *, force: bool, timeout: float,
) -> dict:
    """Desktop removal: close this actor's admission, then stop what it already admitted.

    A tentative marker closes admission first, so the next queued prompt of a
    stopped turn is rejected instead of starting; it stays queued for a restore.
    Navigation does not replay the tentative marker, so a removal that fails is
    never mirrored by Desktop. Without ``force``, any running turn reverts it and
    asks for confirmation. A restore that lands meanwhile wins, and so does a
    turn that will not stop: the marker is reverted and the removal fails.
    A shared folder retires only this actor's chats.
    """
    runtime = service.runtime
    async with runtime.workspace_lifecycle_lock(workspace_id):
        row = await service._workspace(user_id, workspace_id, allow_archived=True, require_feature=False)
        previous = await _read_state(runtime, user_id, workspace_id)
        if not force:
            await runtime.require_idle_workspace(workspace_id, user_id=user_id)
        await service._require_identity(user_id)
        tentative = await write_state(service, user_id, row, True, retiring=True)
    try:
        owned = set(await service.owned_chat_ids(user_id, workspace_id))
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while True:
            if await _read_state(runtime, user_id, workspace_id) != tentative:
                raise WorkspaceArchiveConflict("Project was restored while it was being removed")
            await runtime.quiesce_workspace(
                workspace_id, force=force, timeout=max(0.0, deadline - loop.time()), user_id=user_id,
            )
            # A turn admitted before the marker may still be building its agent.
            if not owned & runtime.workspace_pending_chat_ids():
                break
            if loop.time() >= deadline:
                raise TimeoutError("Timed out waiting for this project's workers to stop")
            await asyncio.sleep(0.05)
        async with runtime.workspace_lifecycle_lock(workspace_id):
            if await _read_state(runtime, user_id, workspace_id) != tentative:
                raise WorkspaceArchiveConflict("Project was restored while it was being removed")
            await service._require_identity(user_id)
            state = await write_state(service, user_id, row, True)
    except BaseException:
        # Keep the retirement lock through rollback even if cleanup is itself
        # cancelled. The next removal must not inherit a tentative marker.
        await join_owned_task(asyncio.create_task(_revert_state(runtime, user_id, workspace_id, tentative, previous)))
        raise
    return {"workspace_id": row.id, "archived": True, "files_preserved": True, "updated_at": state["updated_at"]}


async def _revert_state(runtime: SessionManager, user_id: str, workspace_id: str, written: dict, previous: dict | None) -> None:
    async with runtime.workspace_lifecycle_lock(workspace_id):
        async with runtime.session_factory() as session:
            marker = await session.get(RuntimeMetadataModel, _key(user_id, workspace_id))
            if marker is None or json.loads(marker.value) != written:
                return  # A newer intent superseded this removal.
            if previous is None:
                await session.delete(marker)
            else:
                marker.value = json.dumps(previous)
                marker.updated_at = previous["updated_at"]
            await session.commit()


async def navigation_changes(service: ManagerService, user_id: str) -> list[dict]:
    await service._require_identity(user_id)
    changes = dict((await service.settings(user_id)).workspace_changes)
    for workspace_id, state in (await workspace_states(service, user_id)).items():
        if state.get("retiring") and service.runtime.workspace_retirement_in_progress(user_id, workspace_id):
            continue
        if workspace_id not in changes or state["updated_at"] >= changes[workspace_id]["updated_at"]:
            changes[workspace_id] = state
        else:
            # A late rename/attach receipt may update the label after an
            # archive commits. Only the archive marker owns visibility; a
            # newer metadata timestamp is not an explicit restore request.
            changes[workspace_id] = {**changes[workspace_id], "deleted": state["deleted"]}
    # Old changes must never mutate a now-foreign/shared registration.
    async with service.runtime.session_factory() as session:
        foreign = set((await session.scalars(select(ChatModel.workspace_id).where(ChatModel.user_id != user_id))).all())
    registered = {row.id: row for row in await service.runtime.workspace_store.list() if row.id not in foreign}
    projected = []
    for workspace_id, change in changes.items():
        if workspace_id in registered:
            identity = await asyncio.to_thread(
                desktop_metadata, service.runtime.settings.resolved_data_dir, registered[workspace_id], registered,
            )
            projected.append({**change, **identity})
    await service._require_identity(user_id)
    return projected


async def list_archives(service: ManagerService, user_id: str, *, query: str = "", limit: int = 50,
                        offset: int = 0, chat_offset: int = 0) -> dict:
    await service.require_enabled(user_id)
    if not 1 <= limit <= 100 or offset < 0 or chat_offset < 0 or len(query) > 300:
        raise ValueError("Archive page requires limit 1 to 100, nonnegative offsets and query at most 300 characters")
    states = await workspace_states(service, user_id)
    workspaces, _ = await service._catalog(user_id, include_archived=True)
    by_id = {row.id: row for row in workspaces}
    term = query.casefold().strip()
    matches = sorted((state for workspace_id, state in states.items()
                      if state["deleted"] and workspace_id in by_id
                      and not (state.get("retiring") and service.runtime.workspace_retirement_in_progress(user_id, workspace_id))
                      and (not term or term in (state["name"] + " " + state["workspace_root"] + " " + workspace_id).casefold())),
                     key=lambda item: (item["updated_at"], item["id"]), reverse=True)
    async with service.runtime.session_factory() as session:
        rows = (await session.scalars(select(ChatModel).where(
            ChatModel.user_id == user_id, ChatModel.status == "archived",
            ChatModel.workspace_id.in_(by_id), ~ChatModel.id.startswith(MANAGER_CHAT_PREFIX, autoescape=True),
        ).order_by(ChatModel.updated_at.desc(), ChatModel.id))).all()
    chats = [{
        "chat_id": row.id, "workspace_id": row.workspace_id, "title": row.title,
        "chat_url": chat_url(row.workspace_id, row.id),
        "updated_at": row.updated_at, "workspace_archived": states.get(row.workspace_id, {}).get("deleted", False),
    } for row in rows if not term or term in ((row.title or "") + " " + row.id).casefold()]
    await service.require_enabled(user_id)
    return {
        "workspaces": [{**service._public_workspace(by_id[item["id"]]), "name": item["name"], "archived_at": item["updated_at"]}
                       for item in matches[offset:offset + limit]],
        "chats": chats[chat_offset:chat_offset + limit],
        "total_workspaces": len(matches), "total_chats": len(chats),
        "next_workspace_offset": offset + limit if offset + limit < len(matches) else None,
        "next_chat_offset": chat_offset + limit if chat_offset + limit < len(chats) else None,
    }
