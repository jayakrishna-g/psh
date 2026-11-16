"""Authenticated domain operations scoped to a registered workspace."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Literal, Never

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import JSONResponse
from pydantic import Field
from starlette.concurrency import run_in_threadpool

from local_runtime.chat.sessions import ActiveWorkspaceAgentsError
from local_runtime.deps import (
    SessionManagerOptionalDep,
    SettingsDep,
    WorkspaceRegistryDep,
    WorkspaceStoreDep,
)
from local_runtime.git.catalog import repository_catalog
from local_runtime.git.checkouts import MrCheckouts
from local_runtime.git.clone import CloneLifecycle
from local_runtime.git.discovery import select_repository, workspace_repositories
from local_runtime.git.gitlab import GitLab
from local_runtime.git.lifecycle import WorktreeLifecycle
from local_runtime.git.metadata import WorktreeMetadata
from local_runtime.git.schema import (
    BranchRequest,
    CatalogRequest,
    CloneRequest,
    CommitRequest,
    CreateBranchRequest,
    DiscardRequest,
    FetchRequest,
    FilesRequest,
    HunkRequest,
    LegacyWorktreeRequest,
    ManagedWorktreeRemoveRequest,
    ManagedWorktreeRequest,
    MergeRequestRequest,
    MrCheckoutListRequest,
    MrCheckoutRemoveRequest,
    MrCheckoutRequest,
    PushRequest,
    ShipRequest,
    WorktreeCreateRequest,
    WorktreeRemoveRequest,
    WorktreeWorkspaceRequest,
)
from local_runtime.git.service import (
    GitError,
    GitRepository,
    GitUnavailableError,
    NotRepositoryError,
)
from local_runtime.git.ship import GitShip, GitShipError
from local_runtime.git.worktrees import GitWorktrees
from local_runtime.managed_projects import MR_CHECKOUTS_DIR

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager
    from local_runtime.persistence.sql.workspace_store import WorkspaceStore
    from local_runtime.settings import RuntimeSettings
    from local_runtime.workspace.registry import WorkspaceRegistry

router = APIRouter(prefix="/api/workspaces/{workspace_id}/git", tags=["git"])


def perform[**P, T](operation: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    try:
        return operation(*args, **kwargs)
    except GitUnavailableError as exc:
        raise HTTPException(503, str(exc)) from exc
    except NotRepositoryError as exc:
        raise HTTPException(409, str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(403, "Repository path is not accessible") from exc
    except FileNotFoundError as exc:
        raise HTTPException(404, "Repository path not found") from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (GitError, TimeoutError) as exc:
        raise HTTPException(409, str(exc)) from exc
    except OSError as exc:
        raise HTTPException(409, "Repository filesystem operation failed") from exc


def raise_error(error: Exception) -> Never:
    raise error


def discover(root: str, repository_path: str = ".") -> GitRepository | None:
    try:
        return select_repository(root, repository_path)
    except NotRepositoryError:
        return None


async def get_repository(
    workspace_id: str,
    store: WorkspaceStoreDep,
    repositoryPath: str = Query(default=".", max_length=4096),
) -> GitRepository | None:
    try:
        workspace = await store.get(workspace_id)
    except KeyError as exc:
        raise HTTPException(404, "Workspace not found") from exc
    return await run_in_threadpool(
        lambda: perform(discover, workspace.workspace_root, repositoryPath)
    )


@router.get("/repositories", response_model=None)
async def list_workspace_repositories(
    workspace_id: str,
    store: WorkspaceStoreDep,
    maxDepth: int = Query(default=1, ge=-1, le=100),
    ignoredFolders: list[Annotated[str, Field(max_length=4096)]] | None = Query(
        default=None, max_length=100
    ),
    scanRepositories: list[Annotated[str, Field(min_length=1, max_length=4096)]] | None = Query(
        default=None, max_length=100
    ),
) -> dict[str, Any]:
    try:
        workspace = await store.get(workspace_id)
    except KeyError as exc:
        raise HTTPException(404, "Workspace not found") from exc
    return await run_in_threadpool(
        lambda: perform(
            workspace_repositories,
            workspace.workspace_root,
            maxDepth,
            ignoredFolders,
            scanRepositories,
        )
    )


OptionalRepositoryDep = Annotated[GitRepository | None, Depends(get_repository)]


def require_repository(repo: OptionalRepositoryDep) -> GitRepository:
    if repo is None:
        raise HTTPException(409, "Workspace is not a Git repository")
    return repo


RepositoryDep = Annotated[GitRepository, Depends(require_repository)]


@router.get("/capabilities")
def capabilities(repo: OptionalRepositoryDep) -> dict[str, Any]:
    return {"version": 1, "isRepository": repo is not None, "mutationLock": "git-common-directory"}


@router.get("/identity")
def identity(repo: OptionalRepositoryDep) -> dict[str, Any] | None:
    return perform(repo.identity) if repo else None


@router.get("/status")
def status(repo: OptionalRepositoryDep, includeIgnored: bool = False) -> dict[str, Any]:
    if repo is None:
        return {
            "is_repo": False,
            "branch": "",
            "upstream": None,
            "ahead": 0,
            "behind": 0,
            "hasUpstream": False,
            "files": [],
        }
    return perform(repo.status, includeIgnored)


@router.get("/branches", response_model=None)
def branches(repo: RepositoryDep) -> dict[str, Any]:
    return perform(repo.branches)


@router.get("/log", response_model=None)
def log(repo: RepositoryDep, count: int = Query(default=10, ge=1, le=200)) -> list[dict[str, str]]:
    return perform(repo.log, count)


@router.get("/file-patch", response_model=None)
def file_patch(
    repo: RepositoryDep,
    path: Annotated[str, Query(min_length=1, max_length=16_384)],
    status: Literal["M", "A", "D", "R", "U", "?"] = "M",
    fullContext: bool = False,
    comparisonRef: Annotated[str, Query(max_length=255)] = "HEAD",
    area: Literal["all", "staged", "unstaged"] = "all",
) -> dict[str, Any]:
    return perform(repo.file_patch, path, status, fullContext, comparisonRef, area)


@router.get("/graph", response_model=None)
def graph(
    repo: RepositoryDep,
    count: int = Query(default=100, ge=1, le=200),
    skip: int = Query(default=0, ge=0, le=10000),
    scope: Literal["auto", "all"] = "auto",
) -> dict[str, Any]:
    return perform(repo.graph, count, skip, scope)


@router.get("/commit-files", response_model=None)
def commit_files(repo: RepositoryDep, commit: str = Query(min_length=1, max_length=256)) -> list[dict[str, str]]:
    return perform(repo.commit_files, commit)


@router.get("/commit-patch", response_model=None)
def commit_patch(
    repo: RepositoryDep,
    commit: str = Query(min_length=1, max_length=256),
    path: str | None = Query(default=None, min_length=1, max_length=16_384),
) -> dict[str, Any]:
    return perform(repo.commit_patch, commit, path)


@router.get("/all-changes-patch", response_model=None)
def all_changes_patch(repo: RepositoryDep) -> dict[str, Any]:
    return perform(repo.all_changes_patch)


@router.post("/stage", status_code=204)
def stage(repo: RepositoryDep, body: FilesRequest) -> None:
    perform(repo.stage, body.files)


@router.post("/unstage", status_code=204)
def unstage(repo: RepositoryDep, body: FilesRequest) -> None:
    perform(repo.unstage, body.files)


@router.post("/discard", status_code=204)
def discard(repo: RepositoryDep, body: DiscardRequest) -> None:
    perform(repo.discard, [file.model_dump() for file in body.files], body.area)


@router.post("/hunk", status_code=204)
def hunk(repo: RepositoryDep, body: HunkRequest) -> None:
    perform(repo.stage_hunk, body.patch, body.reverse)


@router.post("/commit")
def commit(repo: RepositoryDep, body: CommitRequest) -> dict[str, str]:
    return {"commitSha": perform(repo.commit, body.message, body.files, body.all)}


@router.post("/checkout", status_code=204)
def checkout(repo: RepositoryDep, body: BranchRequest) -> None:
    perform(repo.checkout, body.branch)


@router.post("/branches", status_code=204)
def create_branch(repo: RepositoryDep, body: CreateBranchRequest) -> None:
    perform(repo.create_branch, body.branch, body.baseRef, body.checkout)


@router.post("/push", status_code=204)
def push(repo: RepositoryDep, body: PushRequest) -> None:
    perform(repo.push, body.remote, body.branch, body.setUpstream)


@router.post("/fetch", status_code=204)
def fetch(repo: RepositoryDep, body: FetchRequest) -> None:
    perform(repo.fetch, body.remote)


@router.post("/pull", status_code=204)
def pull(repo: RepositoryDep) -> None:
    perform(repo.pull)


catalog_router = APIRouter(prefix="/api/git", tags=["git"])


@catalog_router.post("/clone", response_model=None)
async def clone_repository(body: CloneRequest, store: WorkspaceStoreDep) -> dict[str, Any]:
    try:
        return await CloneLifecycle(store).create(body.model_dump())
    except (GitError, ValueError, OSError) as exc:
        return perform(raise_error, exc)


@catalog_router.post("/repositories", response_model=None)
async def repositories(body: CatalogRequest, store: WorkspaceStoreDep) -> dict[str, Any]:
    try:
        return await repository_catalog(store, body.workspaceIds)
    except KeyError as exc:
        raise HTTPException(404, "Workspace not found") from exc


def mr_service(
    store: WorkspaceStore,
    settings: RuntimeSettings,
    manager: SessionManager | None = None,
    registry: WorkspaceRegistry | None = None,
) -> MrCheckouts:
    return MrCheckouts(
        store,
        settings.resolved_data_dir / MR_CHECKOUTS_DIR,
        manager,
        registry,
        data_root=settings.resolved_data_dir,
    )


@catalog_router.post("/mr-checkouts/list", response_model=None)
async def list_mr_checkouts(
    body: MrCheckoutListRequest, store: WorkspaceStoreDep, settings: SettingsDep
) -> list[dict[str, Any]]:
    try:
        return await mr_service(store, settings).list(body.legacyRoot, body.cloneUrl)
    except (GitError, ValueError, OSError) as exc:
        return perform(raise_error, exc)


@catalog_router.post("/mr-checkouts", response_model=None)
async def create_mr_checkout(
    body: MrCheckoutRequest,
    store: WorkspaceStoreDep,
    settings: SettingsDep,
    manager: SessionManagerOptionalDep,
    registry: WorkspaceRegistryDep,
) -> dict[str, Any]:
    try:
        return await mr_service(store, settings, manager, registry).start(body.model_dump())
    except ActiveWorkspaceAgentsError as exc:
        raise HTTPException(
            409, {"reason": "active_agents", "activeAgentCount": exc.active_agent_count}
        ) from exc
    except (GitError, ValueError, OSError) as exc:
        return perform(raise_error, exc)


@catalog_router.post("/mr-checkouts/remove", status_code=204, response_model=None)
async def remove_mr_checkout(
    body: MrCheckoutRemoveRequest,
    store: WorkspaceStoreDep,
    settings: SettingsDep,
    manager: SessionManagerOptionalDep,
    registry: WorkspaceRegistryDep,
) -> None:
    try:
        await mr_service(store, settings, manager, registry).remove(
            body.checkoutId, body.legacyRoot
        )
    except KeyError as exc:
        raise HTTPException(404, "MR checkout not found") from exc
    except ActiveWorkspaceAgentsError as exc:
        raise HTTPException(
            409, {"reason": "active_agents", "activeAgentCount": exc.active_agent_count}
        ) from exc
    except (GitError, ValueError, OSError) as exc:
        return perform(raise_error, exc)


@catalog_router.post("/managed-worktrees/status", response_model=None)
async def managed_worktree_status(
    body: ManagedWorktreeRequest,
    store: WorkspaceStoreDep,
    manager: SessionManagerOptionalDep,
) -> dict[str, Any]:
    try:
        return await WorktreeLifecycle(store, manager).managed_status(body.path)
    except (GitError, ValueError, OSError) as exc:
        return perform(raise_error, exc)


@catalog_router.post("/managed-worktrees/remove", status_code=204, response_model=None)
async def remove_managed_worktree(
    body: ManagedWorktreeRemoveRequest,
    store: WorkspaceStoreDep,
    manager: SessionManagerOptionalDep,
    registry: WorkspaceRegistryDep,
) -> None:
    try:
        await WorktreeLifecycle(store, manager, registry).remove_managed(
            body.path, body.force, body.stopAgents
        )
    except ActiveWorkspaceAgentsError as exc:
        raise HTTPException(
            409, {"reason": "active_agents", "activeAgentCount": exc.active_agent_count}
        ) from exc
    except TimeoutError as exc:
        # A stopped turn did not unwind in time; the worktree stays.
        raise HTTPException(409, str(exc)) from exc
    except (GitError, ValueError, OSError) as exc:
        return perform(raise_error, exc)


@router.get("/worktrees", response_model=None)
def worktrees(repo: RepositoryDep) -> list[dict[str, Any]]:
    return perform(GitWorktrees(repo).list)


@router.post("/worktree-workspaces", response_model=None)
async def create_worktree_workspace(
    workspace_id: str,
    body: WorktreeWorkspaceRequest,
    store: WorkspaceStoreDep,
    manager: SessionManagerOptionalDep,
    registry: WorkspaceRegistryDep,
    repositoryPath: Literal["."] = ".",
) -> dict[str, Any]:
    try:
        data_root = manager.settings.resolved_data_dir if manager is not None else None
        return await WorktreeLifecycle(store, manager, registry, data_root=data_root).create(
            workspace_id, body.model_dump()
        )
    except KeyError as exc:
        raise HTTPException(404, "Workspace not found") from exc
    except (GitError, ValueError, OSError) as exc:
        return perform(raise_error, exc)


@router.post("/worktrees", response_model=None)
def create_worktree(repo: RepositoryDep, body: WorktreeCreateRequest) -> dict[str, Any]:
    def create() -> dict[str, Any]:
        return GitWorktrees(repo).create(
            body.path,
            body.branchName or Path(body.path).name,
            body.baseRef,
            lock=body.lock,
            lock_reason=body.lockReason,
        )

    return perform(create)


@router.post("/worktrees/remove", status_code=204)
async def remove_worktree(
    workspace_id: str,
    body: WorktreeRemoveRequest,
    store: WorkspaceStoreDep,
    manager: SessionManagerOptionalDep,
    registry: WorkspaceRegistryDep,
    repositoryPath: Literal["."] = ".",
) -> None:
    try:
        await WorktreeLifecycle(store, manager, registry).remove(
            workspace_id, body.path, body.force
        )
    except ActiveWorkspaceAgentsError as exc:
        raise HTTPException(
            409, {"reason": "active_agents", "activeAgentCount": exc.active_agent_count}
        ) from exc
    except KeyError as exc:
        raise HTTPException(404, "Workspace not found") from exc
    except (GitError, ValueError, OSError, TimeoutError) as exc:
        perform(raise_error, exc)


@router.get("/gitlab/status", response_model=None)
def gitlab_status(repo: RepositoryDep) -> dict[str, Any]:
    return perform(GitLab(repo).status)


@router.post("/gitlab/merge-requests", response_model=None)
def create_merge_request(repo: RepositoryDep, body: MergeRequestRequest) -> dict[str, Any]:
    return perform(GitLab(repo).create, body.model_dump())


@router.post("/worktree-metadata/adopt", response_model=None)
async def adopt_worktree_metadata(
    workspace_id: str,
    body: LegacyWorktreeRequest,
    store: WorkspaceStoreDep,
    repositoryPath: Literal["."] = ".",
) -> dict[str, Any]:
    try:
        return await WorktreeMetadata(store).adopt(workspace_id, body.model_dump())
    except KeyError as exc:
        raise HTTPException(404, "Workspace not found") from exc
    except (GitError, ValueError, OSError) as exc:
        return perform(raise_error, exc)


@router.post("/ship", response_model=None)
def ship(repo: RepositoryDep, body: ShipRequest) -> dict[str, Any] | JSONResponse:
    try:
        return GitShip(repo).run(body.model_dump(exclude_none=True))
    except GitShipError as exc:
        return JSONResponse(
            status_code=409,
            content={
                "code": "git_ship_failed",
                "message": str(exc),
                "details": {"gitShipResult": exc.result},
            },
        )
