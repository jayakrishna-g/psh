"""Fold duplicate registrations of one project folder back together.

Workspace identity used to be the client's ``workspace_key``. When Desktop
changed its SSH key format, registering the same folder minted a fresh
workspace ID and every chat, memory entry and setting stayed on the old row,
where the client no longer looked. Registration now resolves by folder
(``WorkspaceStore.upsert``); this repairs the duplicates that already exist.

It runs once at startup, after Scratchpad claim recovery and before any
request or queued prompt can open a chat, so nothing is live. For each folder
the most recently used row is kept: every registration touches it, so it is
the ID clients hold now. Each other row is folded in:

1. each chat folder moves under the kept workspace, and its ``meta.json`` and
   Scratchpad manifest are re-keyed to it;
2. memory entries and project settings the kept workspace lacks are copied;
3. one transaction refiles the chat rows and deletes the duplicate row.

Steps 1 and 2 are idempotent and step 3 comes last, so a crash in between
leaves the duplicate row in place and the next startup finishes the job.
Anything else under the duplicate's folder (such as unsent composer drafts)
stays where it is.
"""

from __future__ import annotations

from pathlib import Path

import anyio
import anyio.to_thread
import structlog

from local_runtime.memory import MarkdownMemoryStore
from local_runtime.persistence.chat.chat_metadata import rekey_meta_file
from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.persistence.files.file_layout import (
    chat_dir,
    workspace_dir,
    workspace_memory_dir,
)
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.schemas.workspace import WorkspaceRow
from local_runtime.scratchpad.manifest import (
    ScratchpadManifestError,
    ScratchpadManifestRepository,
)
from local_runtime.workspace.project_settings import absorb_project_settings

logger = structlog.get_logger(__name__)


class WorkspaceMergeError(RuntimeError):
    """The duplicate cannot be folded without a person deciding what to keep."""


async def fold_duplicate_workspaces(store: WorkspaceStore, data_root: Path) -> int:
    """Fold every folder's duplicate project rows into one; return how many
    rows were folded. Never raises: a duplicate that cannot be folded is
    logged and left for the next startup."""
    try:
        groups = await store.duplicate_projects()
    except Exception:
        logger.exception("workspace.fold_scan_failed")
        return 0
    folded = 0
    for rows in groups:
        if any(row.worktree for row in rows):
            # Worktree rows carry Git ownership; never fold them blindly.
            logger.warning(
                "workspace.fold_skipped",
                reason="worktree",
                workspace_ids=[row.id for row in rows],
            )
            continue
        target, *duplicates = rows
        for source in duplicates:
            try:
                await _fold(store, data_root, source=source, target=target)
                folded += 1
            except Exception:
                logger.exception(
                    "workspace.fold_failed",
                    source_workspace_id=source.id,
                    target_workspace_id=target.id,
                )
    return folded


async def _fold(
    store: WorkspaceStore, data_root: Path, *, source: WorkspaceRow, target: WorkspaceRow
) -> None:
    if await anyio.to_thread.run_sync(_has_pending_claims, data_root, source.id):
        # Claim recovery resolves these against the chat's current folder and
        # has just failed to; moving the chat would strand the claim.
        raise WorkspaceMergeError(f"Workspace {source.id} has unresolved Scratchpad claims")
    chat_ids = await store.chat_ids(source.id)
    folders = await anyio.to_thread.run_sync(
        _move_chat_folders, data_root, source.id, target.id, chat_ids
    )
    memory_entries, settings_added = await anyio.to_thread.run_sync(
        _absorb_workspace_state, data_root, source.id, target.id
    )
    chats = await store.fold_into(source.id, target.id)
    leftover = await anyio.to_thread.run_sync(_prune_empty_dirs, workspace_dir(data_root, source.id))
    logger.info(
        "workspace.folded",
        source_workspace_id=source.id,
        target_workspace_id=target.id,
        workspace_root=target.workspace_root,
        chats=chats,
        chat_folders=folders,
        memory_entries=memory_entries,
        settings_added=settings_added,
        leftover_files=leftover,
    )


def _has_pending_claims(data_root: Path, workspace_id: str) -> bool:
    drafts = workspace_dir(data_root, workspace_id) / "scratchpad" / "drafts"
    return any(drafts.glob("*/transactions/claim_*.json"))


def _move_chat_folders(
    data_root: Path, source_id: str, target_id: str, chat_ids: list[str]
) -> int:
    """Move each chat folder under the target and re-key it there; return how
    many folders moved. Folders a previous attempt already moved are re-keyed
    again, which is a no-op once done."""
    manifests = ScratchpadManifestRepository(data_root)
    moved = 0
    for chat_id in chat_ids:
        source = chat_dir(data_root, source_id, chat_id)
        target = chat_dir(data_root, target_id, chat_id)
        if source.exists():
            if target.exists():
                raise WorkspaceMergeError(
                    f"Chat {chat_id} has folders under both {source_id} and {target_id}"
                )
            target.parent.mkdir(parents=True, exist_ok=True)
            atomic_replace(source, target)
            moved += 1
        if target.is_dir():
            _rekey_chat_folder(manifests, target, workspace_id=target_id, chat_id=chat_id)
    return moved


def _rekey_chat_folder(
    manifests: ScratchpadManifestRepository, folder: Path, *, workspace_id: str, chat_id: str
) -> None:
    try:
        rekey_meta_file(folder, workspace_id=workspace_id, chat_id=chat_id)
    except ValueError:
        # Unreadable before the move as well; ChatMetaStore falls back to defaults.
        logger.warning("workspace.fold_meta_unreadable", chat_id=chat_id)
    try:
        manifest = manifests.load_chat(workspace_id, chat_id)
    except ScratchpadManifestError:
        logger.warning("workspace.fold_scratchpad_unreadable", chat_id=chat_id)
        return
    # save_chat files the manifest by its own workspace_id, so a stale one
    # would recreate the folder under the folded workspace.
    if manifest is not None and manifest.workspace_id != workspace_id:
        manifests.save_chat(manifest.model_copy(update={"workspace_id": workspace_id}))


def _absorb_workspace_state(data_root: Path, source_id: str, target_id: str) -> tuple[int, bool]:
    source_memory = workspace_memory_dir(data_root, source_id)
    entries = 0
    if source_memory.is_dir():
        entries = MarkdownMemoryStore(workspace_memory_dir(data_root, target_id)).absorb(
            MarkdownMemoryStore(source_memory)
        )
    return entries, absorb_project_settings(data_root, source_id, target_id)


def _prune_empty_dirs(root: Path) -> int:
    """Remove empty directories under ``root`` (and ``root`` itself if it ends
    up empty); return how many files remain."""
    if not root.is_dir():
        return 0
    remaining = 0
    for path in sorted(root.rglob("*"), key=lambda item: len(item.parts), reverse=True):
        if path.is_symlink() or not path.is_dir():
            remaining += 1
            continue
        try:
            path.rmdir()
        except OSError:
            pass
    try:
        root.rmdir()
    except OSError:
        pass
    return remaining
