"""Bounded worktree metadata for registered projects Space Assistant may manage.

Git topology is used internally to select a project family. It is never returned
wholesale: unregistered and foreign workspace paths are outside this projection.
Inspection neither changes the checkout nor enrolls worktree identity markers.
"""

from __future__ import annotations

import hashlib
import os
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sqlalchemy import func, or_, select
from starlette.concurrency import run_in_threadpool

from local_runtime.git.service import (
    GitError,
    GitRepository,
    GitUnavailableError,
    NotRepositoryError,
    repository_locks,
)
from local_runtime.git.worktrees import GitWorktrees, read_worktree_id
from local_runtime.persistence.sql.models import ChatModel, PromptQueueModel, WorkspaceModel

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager
    from local_runtime.manager.service import ManagerService
    from local_runtime.schemas.workspace import WorkspaceRow


MAX_PAGE = 50
PAGE_SECONDS = 20


def _canonical(value: str | Path) -> str:
    return os.path.normcase(str(Path(value).resolve()))


def _same_path(value: object, path: Path) -> bool:
    return (
        isinstance(value, str)
        and Path(value).is_absolute()
        and _canonical(value) == _canonical(path)
    )


def _incarnation(repo: GitRepository) -> str:
    """Read the existing marker or compute its legacy identity without writing it."""
    try:
        return read_worktree_id(repo.git_dir / "cairnly-worktree-id")
    except FileNotFoundError:
        directory = repo.git_dir.stat()
        pointer = (repo.root / ".git").stat()
        return hashlib.sha256(
            f"{repo.common_dir}:{repo.root}:{directory.st_dev}:{directory.st_ino}:{pointer.st_ctime_ns}".encode()
        ).hexdigest()


class ForeignCheckout(ValueError):
    """The folder is readable Git state, but not the registered managed checkout."""


def validate_restore_target(row: WorkspaceRow) -> None:
    """Validate managed provenance off-thread without enrolling identity markers.

    Ordinary projects have no worktree provenance; their caller checks that the
    folder exists. A managed registration must still refer to its original Git
    repository and checkout before its archive marker can be cleared. Raises
    ``ForeignCheckout`` when the folder verifiably holds something else.
    """
    metadata = getattr(row, "worktree", None)
    if not metadata:
        return
    try:
        repo = GitRepository(row.workspace_root, management_only=True)
        with repository_locks.hold(repo.common_dir):
            # Refresh after obtaining the lifecycle lock in case a preceding
            # worktree operation replaced the pointer while this caller waited.
            repo = GitRepository(row.workspace_root, management_only=True)
            if not (
                isinstance(metadata, dict)
                and repo.git_dir != repo.common_dir
                and _same_path(row.workspace_root, repo.root)
                and _same_path(metadata.get("path"), repo.root)
                and _same_path(metadata.get("gitCommonDir"), repo.common_dir)
                and metadata.get("worktreeId") == _incarnation(repo)
                and any(
                    _same_path(tree["path"], repo.root)
                    and not tree["prunable"]
                    and not tree["bare"]
                    for tree in GitWorktrees(repo).list()
                )
            ):
                raise ForeignCheckout("This folder now holds a different checkout")
    except ForeignCheckout:
        raise
    except NotRepositoryError:
        raise ForeignCheckout("This folder is no longer a Git checkout") from None
    except (GitError, OSError, ValueError):
        raise ValueError(
            "Managed checkout identity is unavailable or its repository changed; "
            "restore the original checkout first"
        ) from None


def _public_row(row: WorkspaceRow, archived: set[str]) -> dict[str, Any]:
    metadata = row.worktree or {}
    name = (
        row.client_context.get("manager_workspace_name")
        or metadata.get("workspaceName")
        or Path(row.workspace_root).name
    )
    return {
        "workspace_id": row.id,
        "name": str(name)[:500],
        "workspace_root": row.workspace_root[:4096],
        "is_main": None,
        "is_worktree": None,
        "managed": False,
        "worktree_id": None,
        "branch": None,
        "head": None,
        "detached": None,
        "locked": None,
        "archived": row.id in archived,
        "dirty": None,
        "inspected_at": datetime.now(UTC).isoformat(),
        "error": None,
    }


def _unavailable(error: Exception) -> str:
    # Git diagnostics can contain file names, other worktree paths or config.
    # Return useful categories instead of forwarding those raw diagnostics.
    if isinstance(error, GitUnavailableError):
        return "Git is unavailable on this Runtime"
    if isinstance(error, FileNotFoundError):
        return "Workspace folder is unavailable"
    if isinstance(error, NotRepositoryError):
        return "Workspace is not a Git repository"
    if isinstance(error, PermissionError):
        return "Workspace folder is not accessible"
    if isinstance(error, ValueError):
        return "Worktree identity is unavailable"
    if isinstance(error, OSError):
        return "Workspace filesystem is unavailable"
    return "Git inspection is unavailable; retry this registered project"


def _dirty_counts(files: list[dict[str, Any]]) -> dict[str, int]:
    return {
        "staged": sum(bool(file["staged"]) for file in files),
        "unstaged": sum(
            bool(file["unstaged"]) and file["indexStatus"] not in {"?", "!"} for file in files
        ),
        "untracked": sum(file["indexStatus"] == "?" for file in files),
        "ignored": sum(file["indexStatus"] == "!" for file in files),
        "conflicted": sum(bool(file["conflicted"]) for file in files),
        "total": len(files),
    }


def _inspect_row(
    row: WorkspaceRow, archived: set[str], common_dir: Path, trees: dict[str, dict]
) -> dict[str, Any]:
    result = _public_row(row, archived)
    try:
        repo = GitRepository(row.workspace_root, management_only=True)
        if repo.common_dir != common_dir:
            result["error"] = "Repository identity changed; refresh the registered project"
            return result
        tree = trees.get(_canonical(repo.root))
        if tree is None or tree["prunable"]:
            result["error"] = "Worktree registration is unavailable"
            return result
        linked = repo.git_dir != repo.common_dir
        incarnation = _incarnation(repo) if linked else None
        metadata = row.worktree or {}
        branch, detached = repo.run(
            ["symbolic-ref", "--quiet", "--short", "HEAD"],
            allowed=(0, 1),
            timeout=5,
            max_output=4096,
        )
        status = repo.status(include_ignored=True, include_diff_stats=False)
        dirty = _dirty_counts(status["files"])
        if status.get("submodulesUninspected"):
            dirty["submodules_uninspected"] = status["submodulesUninspected"]
        result.update(
            is_main=not linked,
            is_worktree=linked,
            worktree_id=incarnation,
            branch=branch.strip()[:256] if not detached else None,
            head=repo.head_commit(),
            detached=bool(detached),
            locked=tree["locked"],
            managed=bool(
                linked
                and _same_path(metadata.get("path"), repo.root)
                and _same_path(metadata.get("gitCommonDir"), repo.common_dir)
                and metadata.get("worktreeId") == incarnation
            ),
            dirty=dirty,
        )
    except (GitError, OSError, ValueError) as error:
        result["error"] = _unavailable(error)
    result["inspected_at"] = datetime.now(UTC).isoformat()
    return result


def _inspect_family(
    source: WorkspaceRow, rows: list[WorkspaceRow], archived: set[str], status: str, limit: int, offset: int
) -> dict[str, Any]:
    deadline = time.monotonic() + PAGE_SECONDS
    result = {
        "source_workspace_id": source.id,
        "repository_id": None,
        "worktrees": [],
        "total_worktrees": 0,
        "next_offset": None,
    }
    try:
        repo = GitRepository(source.workspace_root, management_only=True)
        # Topology, identity checks and status run under one worker thread's
        # common-directory lock; an async task never holds this thread RLock.
        with repository_locks.hold(repo.common_dir):
            trees = {_canonical(tree["path"]): tree for tree in GitWorktrees(repo).list()}
            result["repository_id"] = hashlib.sha256(os.fsencode(repo.common_dir)).hexdigest()
            family = []
            for row in rows:
                metadata = row.worktree or {}
                registered_root = _canonical(row.workspace_root)
                # Missing Runtime-managed trees remain visible as unavailable.
                # Their old metadata never verifies a replaced Git incarnation.
                historical = _same_path(
                    metadata.get("path"), Path(row.workspace_root)
                ) and _same_path(metadata.get("gitCommonDir"), repo.common_dir)
                if row.id != source.id and registered_root not in trees and not historical:
                    continue
                if status != "all" and (row.id in archived) != (status == "archived"):
                    continue
                family.append(row)
            family.sort(key=lambda row: row.id)
            result["total_worktrees"] = len(family)
            result["next_offset"] = offset + limit if offset + limit < len(family) else None
            for row in family[offset : offset + limit]:
                if time.monotonic() >= deadline:
                    item = _public_row(row, archived)
                    item["error"] = "Inspection deadline reached; retry a smaller page"
                else:
                    item = _inspect_row(row, archived, repo.common_dir, trees)
                result["worktrees"].append(item)
    except (GitError, OSError, ValueError) as error:
        if status == "all" or (source.id in archived) == (status == "archived"):
            result["total_worktrees"] = 1
            if offset == 0:
                item = _public_row(source, archived)
                item["error"] = _unavailable(error)
                result["worktrees"] = [item]
    return result


async def _activity(runtime: SessionManager, user_id: str, items: list[dict]) -> None:
    ids = [item["workspace_id"] for item in items]
    counts = {
        workspace_id: {
            "active_chats": 0,
            "active_turns": 0,
            "background_tasks": 0,
            "queued_prompts": 0,
        }
        for workspace_id in ids
    }
    if ids:
        async with runtime.session_factory() as session:
            chats = (
                await session.execute(
                    select(ChatModel.id, ChatModel.workspace_id).where(
                        ChatModel.user_id == user_id,
                        ChatModel.status == "active",
                        ChatModel.workspace_id.in_(ids),
                    )
                )
            ).all()
            queued = (
                await session.execute(
                    select(ChatModel.workspace_id, func.count(PromptQueueModel.id))
                    .join(
                        PromptQueueModel,
                        PromptQueueModel.chat_id == ChatModel.id,
                    )
                    .where(
                        ChatModel.user_id == user_id, ChatModel.workspace_id.in_(ids),
                        PromptQueueModel.state.in_(("queued", "starting")),
                    )
                    .group_by(ChatModel.workspace_id)
                )
            ).all()
        for workspace_id, count in queued:
            counts[workspace_id]["queued_prompts"] = count
        for chat_id, workspace_id in chats:
            counts[workspace_id]["active_chats"] += 1
            agent = runtime.chat_agents.get(chat_id)
            if agent is not None:
                turn = agent.current_turn_task
                counts[workspace_id]["active_turns"] += int(
                    agent.is_running or bool(turn and not turn.done())
                )
                counts[workspace_id]["background_tasks"] += agent.running_background_count()
    for item in items:
        item["activity"] = counts[item["workspace_id"]]


async def inspect_worktrees(
    service: ManagerService,
    user_id: str,
    source_workspace_id: str,
    *,
    status: str = "all",
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    """Inspect only exclusive registered rows in an owned source's Git family."""
    if (
        type(limit) is not int
        or not 1 <= limit <= MAX_PAGE
        or type(offset) is not int
        or offset < 0
        or status not in {"all", "active", "archived"}
    ):
        raise ValueError(
            "Worktree pages require status all/active/archived, limit 1 to 50 and a nonnegative offset"
        )
    source = await service._exclusive_workspace(user_id, source_workspace_id, allow_archived=True)
    runtime = service.runtime
    rows = await runtime.workspace_store.list()
    async with runtime.session_factory() as session:
        foreign = set(
            (
                await session.scalars(
                    select(ChatModel.workspace_id).where(ChatModel.user_id != user_id).distinct()
                )
            ).all()
        )
    rows = [row for row in rows if row.id not in foreign]
    archived = await service.archived_workspace_ids(user_id)
    result = await run_in_threadpool(_inspect_family, source, rows, archived, status, limit, offset)
    current_source = await service._exclusive_workspace(
        user_id, source_workspace_id, allow_archived=True
    )
    if current_source.workspace_root != source.workspace_root:
        raise ValueError("Source project changed during inspection; retry")
    # Recheck ownership and registration after off-thread IO; a concurrent user
    # change cannot expose an entry selected under earlier ownership.
    ids = [item["workspace_id"] for item in result["worktrees"]]
    if ids:
        async with runtime.session_factory() as session:
            valid = dict(
                (
                    await session.execute(
                        select(WorkspaceModel.id, WorkspaceModel.workspace_root).where(
                            WorkspaceModel.id.in_(ids),
                            or_(
                                WorkspaceModel.workspace_key.is_(None),
                                ~WorkspaceModel.workspace_key.startswith("cairnly-internal:"),
                            ),
                            ~select(ChatModel.id)
                            .where(
                                ChatModel.workspace_id == WorkspaceModel.id,
                                ChatModel.user_id != user_id,
                            )
                            .exists(),
                        )
                    )
                ).all()
            )
        original_roots = {row.id: row.workspace_root for row in rows}
        result["worktrees"] = [
            item
            for item in result["worktrees"]
            if valid.get(item["workspace_id"]) == original_roots.get(item["workspace_id"])
        ]
    await _activity(runtime, user_id, result["worktrees"])
    result["refreshed_at"] = datetime.now(UTC).isoformat()
    return result
