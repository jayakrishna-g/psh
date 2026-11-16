"""Worktree provenance belongs to Runtime; topology and branches belong to Git."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

import anyio
import anyio.from_thread
from starlette.concurrency import run_in_threadpool

from local_runtime.git.service import GitRepository, NotRepositoryError, repository_locks, valid_ref
from local_runtime.git.worktrees import GitWorktrees, worktree_id
from local_runtime.schemas.workspace import WorkspaceRow

if TYPE_CHECKING:
    from local_runtime.persistence.sql.workspace_store import WorkspaceStore


def same_path(value: object, path: Path) -> bool:
    return isinstance(value, str) and Path(value).is_absolute() and Path(value).resolve() == path


def live_worktree(
    repo: GitRepository,
    rows: list[WorkspaceRow],
    identity: dict[str, Any],
    trees: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """Project verified Runtime provenance onto the current Git worktree.

    Multiple client registrations can share one path with separate chat history.
    Read provenance across those registrations without merging or deleting them.
    """
    if not identity["isWorktree"]:
        return None
    current = next((tree for tree in trees if same_path(tree["path"], repo.root)), None)
    if current is None or current["prunable"]:
        return None
    main = next((tree for tree in trees if not tree["bare"]), None)
    if main is None:
        return None
    # Do not create identity markers while merely discovering unowned worktrees.
    if not any(
        same_path(row.workspace_root, repo.root) and getattr(row, "worktree", None) for row in rows
    ):
        return None
    incarnation = worktree_id(repo)
    for row in rows:
        metadata = getattr(row, "worktree", None) or {}
        if not (
            same_path(row.workspace_root, repo.root)
            and same_path(metadata.get("path"), repo.root)
            and same_path(metadata.get("gitCommonDir"), repo.common_dir)
            and metadata.get("worktreeId") == incarnation
        ):
            continue
        source_root = Path(main["path"]).resolve()
        source = next(
            (
                item
                for item in rows
                if item.id == metadata.get("sourceWorkspaceId")
                and same_path(item.workspace_root, source_root)
            ),
            None,
        )
        source = source or next(
            (item for item in rows if same_path(item.workspace_root, source_root)), None
        )
        return {
            "sourceWorkspaceId": source.id if source else None,
            "sourceWorkspaceRoot": str(source_root),
            "gitCommonDir": str(repo.common_dir),
            "path": str(repo.root),
            "branch": identity["branch"] or "",
            "baseRef": metadata.get("baseRef"),
            "workspaceName": metadata.get("workspaceName") or repo.root.name,
            "worktreeId": incarnation,
            **({"creationId": metadata["creationId"]} if metadata.get("creationId") else {}),
        }
    return None


class WorktreeMetadata:
    def __init__(self, store: WorkspaceStore) -> None:
        self.store = store

    async def adopt(self, workspace_id: str, legacy: dict[str, Any]) -> dict[str, Any]:
        row = await self.store.get(workspace_id)
        return await run_in_threadpool(self._adopt, row, legacy)

    def _adopt(self, row: WorkspaceRow, legacy: dict[str, Any]) -> dict[str, Any]:
        try:
            repo = GitRepository(row.workspace_root)
        except NotRepositoryError:
            return {"status": "obsolete", "worktree": None}
        with repository_locks.hold(repo.common_dir):
            rows = anyio.from_thread.run(self._rows)
            identity = repo.identity()
            trees = GitWorktrees(repo).list()
            existing = live_worktree(repo, rows, identity, trees)
            if existing:
                return {"status": "already_owned", "worktree": existing}
            main = next((tree for tree in trees if not tree["bare"]), None)
            if not (
                identity["isWorktree"]
                and main
                and repo.workspace_root == repo.root
                and same_path(legacy.get("path"), repo.root)
                and same_path(legacy.get("gitCommonDir"), repo.common_dir)
                and same_path(legacy.get("sourceWorkspaceRoot"), Path(main["path"]).resolve())
                and any(
                    same_path(tree["path"], repo.root) and not tree["prunable"] for tree in trees
                )
            ):
                return {"status": "obsolete", "worktree": None}
            # A legacy source ID is a client record, not a Runtime identity. Find
            # the actual primary workspace on this host instead of trusting it.
            source = next(
                (
                    item
                    for item in rows
                    if same_path(item.workspace_root, Path(main["path"]).resolve())
                ),
                None,
            )
            base = None
            try:
                ref = valid_ref(legacy.get("baseRef") or "")
            except ValueError:
                pass
            else:
                value, code = repo.run(
                    ["rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"], allowed=(0, 1, 128)
                )
                if code == 0:
                    base = value.strip()
            metadata = {
                "sourceWorkspaceId": source.id if source else None,
                "sourceWorkspaceRoot": str(Path(main["path"]).resolve()),
                "gitCommonDir": str(repo.common_dir),
                "path": str(repo.root),
                "branch": identity["branch"] or "",
                "baseRef": base,
                "workspaceName": repo.root.name,
                "worktreeId": worktree_id(repo),
                "adoptedFrom": "desktop",
            }
            saved = anyio.from_thread.run(self.store.set_worktree, row.id, metadata)
            return {
                "status": "adopted",
                "worktree": live_worktree(repo, [saved, *rows], identity, trees),
            }

    async def _rows(self) -> list[WorkspaceRow]:
        return await self.store.list(include_internal=True)
