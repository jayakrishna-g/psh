"""Live catalog of Git repositories behind registered Runtime workspaces."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any

from starlette.concurrency import run_in_threadpool

from local_runtime.git.metadata import live_worktree
from local_runtime.git.service import GitError, GitRepository, NotRepositoryError, safe_error
from local_runtime.git.worktrees import GitWorktrees
from local_runtime.schemas.workspace import WorkspaceRow

if TYPE_CHECKING:
    from local_runtime.persistence.sql.workspace_store import WorkspaceStore


def inspect_workspace(workspace: WorkspaceRow, rows: list[WorkspaceRow]) -> dict[str, Any]:
    result = {
        "workspaceId": workspace.id,
        "workspaceRoot": workspace.workspace_root,
        "identity": None,
        "worktree": None,
        "error": None,
    }
    try:
        repo = GitRepository(workspace.workspace_root)
        result["identity"] = repo.identity()
        result["worktrees"] = GitWorktrees(repo).list()
        result["worktree"] = live_worktree(repo, rows, result["identity"], result["worktrees"])
    except NotRepositoryError:
        pass
    except (GitError, OSError, ValueError) as exc:
        result.update(identity=None, worktree=None, error=safe_error(str(exc)))
    return result


async def repository_catalog(
    store: WorkspaceStore, workspace_ids: list[str] | None = None
) -> dict[str, Any]:
    # Selection is by registered ID, never a request-supplied filesystem root.
    all_rows = await store.list(include_internal=True)
    rows = [
        row
        for row in all_rows
        if not (getattr(row, "workspace_key", None) or "").startswith("cairnly-internal:")
    ]
    missing = []
    if workspace_ids is not None:
        by_id = {row.id: row for row in all_rows}
        selected = list(dict.fromkeys(workspace_ids))
        rows = [by_id[workspace_id] for workspace_id in selected if workspace_id in by_id]
        missing = [
            {
                "workspaceId": workspace_id,
                "workspaceRoot": "",
                "identity": None,
                "worktree": None,
                "error": "Workspace not found",
            }
            for workspace_id in selected
            if workspace_id not in by_id
        ]
    limit = asyncio.Semaphore(4)

    async def inspect(row: WorkspaceRow) -> dict[str, Any]:
        async with limit:
            return await run_in_threadpool(inspect_workspace, row, all_rows)

    workspaces = await asyncio.gather(*(inspect(row) for row in rows))
    workspaces.extend(missing)
    repositories: dict[str, dict[str, Any]] = {}
    for workspace in workspaces:
        identity = workspace["identity"]
        trees = workspace.pop("worktrees", [])
        if identity is None:
            continue
        key = identity["repositoryId"]
        repository = repositories.setdefault(
            key,
            {
                "repositoryId": key,
                "gitCommonDir": identity["gitCommonDir"],
                "remotes": identity["remotes"],
                "workspaceIds": [],
                "worktrees": trees,
            },
        )
        repository["workspaceIds"].append(workspace["workspaceId"])
    return {"workspaces": workspaces, "repositories": list(repositories.values())}
