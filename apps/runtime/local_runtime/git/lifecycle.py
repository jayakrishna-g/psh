"""Runtime-managed worktree registration and ownership-aware rollback."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

import anyio
import anyio.from_thread
from starlette.concurrency import run_in_threadpool

from local_runtime.git.service import GitError, GitRepository, repository_locks, safe_error
from local_runtime.git.worktrees import GitWorktrees, managed_worktrees_root, worktree_id
from local_runtime.schemas.workspace import WorkspaceRow
from local_runtime.workspace.project_settings import import_project_settings

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager
    from local_runtime.persistence.sql.workspace_store import WorkspaceStore
    from local_runtime.workspace.registry import WorkspaceRegistry

# Files of each kind a managed worktree's status names; the counts are complete.
MANAGED_STATUS_FILES = 20


class WorktreeLifecycle:
    def __init__(
        self,
        store: WorkspaceStore,
        manager: SessionManager | None = None,
        registry: WorkspaceRegistry | None = None,
        home: Path | None = None,
        data_root: Path | None = None,
        management_only: bool = False,
    ) -> None:
        self.store = store
        self.manager = manager
        self.registry = registry
        self.home = home
        # Where per-project settings live; a new worktree imports its
        # source's. None (tests, bare stores) skips the import.
        self.data_root = data_root
        self.management_only = management_only

    async def create(
        self,
        source_workspace_id: str,
        request: dict[str, Any],
        *,
        reopen_workspace_id: str | None = None,
    ) -> dict[str, Any]:
        """Make a worktree at the request's destination and register it.

        ``reopen_workspace_id`` names a registration the caller already owns
        there, to be taken back rather than refused -- what the MR checkout
        does when a checkout is remade at a path it registered before. A
        registration belonging to anything else is still refused, and an id
        that no longer exists simply matches nothing.
        """
        source = await self.store.get(source_workspace_id)
        return await run_in_threadpool(
            self._create, source, request, reopen_workspace_id=reopen_workspace_id
        )

    def _create(
        self,
        source: WorkspaceRow,
        request: dict[str, Any],
        *,
        merge_request: dict[str, Any] | None = None,
        detached: bool = False,
        reopen_workspace_id: str | None = None,
    ) -> dict[str, Any]:
        repo = GitRepository(source.workspace_root, management_only=self.management_only)
        trees = GitWorktrees(repo, self.home)
        # The entire transaction retains the SAME worker thread's RLock.
        # Async DB calls run back on the event loop; no thread lock is held by
        # an async task where other tasks could accidentally re-enter it.
        with repository_locks.hold(repo.common_dir):
            main = next((item for item in trees.list() if not item["bare"]), None)
            destination = (
                trees.destination(request["location"].strip())
                if request.get("location") is not None
                else trees.managed_path(request["workspaceName"])
            )
            rows = anyio.from_thread.run(self._registrations)
            matches = [
                row for row in rows if Path(row.workspace_root).resolve() == destination.resolve()
            ]
            if any(row.id != reopen_workspace_id for row in matches):
                raise GitError("A Runtime workspace is already registered at the destination")
            reopened = next((row for row in matches if row.id == reopen_workspace_id), None)
            receipt = trees.create_workspace_tree(request, detached=detached)
            source_metadata = getattr(source, "worktree", None) or {}
            if source_metadata and source_metadata.get("gitCommonDir") != str(repo.common_dir):
                source_metadata = {}  # A replaced repository is a new family.
            metadata = {
                "sourceWorkspaceId": source_metadata.get("sourceWorkspaceId", source.id),
                "sourceWorkspaceRoot": main["path"] if main else str(repo.root),
                "gitCommonDir": str(repo.common_dir),
                "branch": receipt["branch"] or "",
                "baseRef": receipt["baseRef"],
                "path": receipt["path"],
                "workspaceName": receipt["workspaceName"],
                "creationId": receipt["creationId"],
                "worktreeId": worktree_id(
                    GitRepository(receipt["path"], management_only=self.management_only)
                ),
                **({"mergeRequest": merge_request} if merge_request else {}),
            }
            try:
                row = (
                    anyio.from_thread.run(self.store.set_worktree, reopened.id, metadata)
                    if reopened
                    else anyio.from_thread.run(
                        self.store.create_worktree, receipt["path"], metadata
                    )
                )
            except Exception as exc:
                if reopened:
                    # This registration predates the attempt and may own chats.
                    # Never delete it to roll back a failed metadata update.
                    detail = ""
                    try:
                        trees.unlock(receipt["path"], receipt["creationId"])
                    except GitError as unlock_error:
                        detail = f" Worktree remains locked: {safe_error(str(unlock_error))}"
                    raise GitError(
                        f"Worktree created at {receipt['path']}, but registration could not be updated. Files and workspace history were preserved.{detail}"
                    ) from exc
                try:
                    # Even a failed DB response can follow a successful commit.
                    # Resolve ownership before removing anything from disk.
                    rows = anyio.from_thread.run(self._registrations)
                    matches = [
                        row
                        for row in rows
                        if Path(row.workspace_root)
                        .resolve()
                        .is_relative_to(Path(receipt["path"]).resolve())
                    ]
                    if any(
                        Path(row.workspace_root).resolve() != Path(receipt["path"]).resolve()
                        or (getattr(row, "worktree", None) or {}).get("creationId")
                        != receipt["creationId"]
                        for row in matches
                    ):
                        raise GitError(
                            "A different workspace now owns the destination or a nested directory"
                        )
                    for row in matches:
                        anyio.from_thread.run(self._quiesce, row.id, False)
                    trees.rollback(receipt, receipt["createdBranch"])
                    for row in matches:
                        anyio.from_thread.run(self.store.delete, row.id)
                except Exception as cleanup:
                    raise GitError(
                        f"{safe_error(str(exc))} Rollback incomplete; worktree preserved at {receipt['path']}: {safe_error(str(cleanup))}"
                    ) from exc
                raise
            warnings = []
            if repo.management_filters_skipped:
                warnings.append(
                    "Configured checkout filters were skipped; the worktree contains committed file content."
                )
            try:
                trees.unlock(receipt["path"], receipt["creationId"])
                receipt["locked"] = False
                receipt.pop("lockReason", None)
            except GitError as exc:
                # Registration succeeded. Preserve the valid workspace and
                # make the remaining lock explicit instead of deleting it.
                warnings.append(f"Worktree created but remains locked: {safe_error(str(exc))}")
            if self.data_root is not None:
                try:
                    import_project_settings(self.data_root, source.id, row.id)
                except (OSError, ValueError) as exc:
                    # The worktree is committed; missing settings only mean
                    # it starts with defaults.
                    warnings.append(f"Project settings were not copied: {safe_error(str(exc))}")
            return {
                "workspaceId": row.id,
                "workspaceRoot": row.workspace_root,
                "worktree": metadata,
                "gitWorktree": receipt,
                "warnings": warnings,
            }

    async def remove(self, source_workspace_id: str, path: str, force: bool = False) -> None:
        source = await self.store.get(source_workspace_id)
        await run_in_threadpool(self._remove, source, path, force)

    def _remove(self, source: WorkspaceRow, path: str, force: bool) -> None:
        repo = GitRepository(source.workspace_root)
        trees = GitWorktrees(repo, self.home)
        self._remove_tree(repo, trees, trees.destination(path), force, stop_agents=force)

    def _remove_tree(
        self, repo: GitRepository, trees: GitWorktrees, destination: Path, force: bool, *, stop_agents: bool
    ) -> None:
        """``force`` removes files git would keep (changes, ignored files);
        ``stop_agents`` stops turns running in projects in the worktree."""
        with repository_locks.hold(repo.common_dir):
            target = trees._registered(destination)
            if target["locked"]:
                raise GitError("Worktree is locked; unlock it before removal")
            if not force and GitRepository(destination).status(True)["files"]:
                raise GitError("Worktree contains modified, untracked or ignored files")
            rows = anyio.from_thread.run(self._registrations)
            for row in rows:
                if Path(row.workspace_root).resolve().is_relative_to(destination):
                    anyio.from_thread.run(self._quiesce, row.id, stop_agents)
            # The destructive boundary rechecks dirty/ignored files even after
            # quiescence. Registration and chat history are retained, as with
            # ordinary Git worktree removal; removing them is a separate action.
            trees.remove(str(destination), force)

    # Worktrees Cairnly made under ~/.cairnly-workspaces/worktrees, by their path
    # alone: Settings → Storage finds them on disk, where the project they
    # came from may be gone, so it knows no source workspace.

    def managed_root(self) -> Path:
        return managed_worktrees_root((self.home or Path.home()).resolve())

    async def managed_status(self, path: str) -> dict[str, Any]:
        """What removing the worktree at ``path`` loses: changed and untracked
        files (the first few of each), how many ignored ones, and how many
        agents are working in projects there. Its commits stay in the repository."""
        return await run_in_threadpool(self._managed_status, path)

    async def remove_managed(self, path: str, force: bool = False, stop_agents: bool = False) -> None:
        await run_in_threadpool(self._remove_managed, path, force, stop_agents)

    def _managed_status(self, path: str) -> dict[str, Any]:
        _, _, destination = self._managed(path)
        status = GitRepository(destination).status(True)
        rows = anyio.from_thread.run(self._registrations)
        inside = {row.id for row in rows if Path(row.workspace_root).resolve().is_relative_to(destination)}
        changed = [item["path"] for item in status["files"] if item["indexStatus"] not in {"?", "!"}]
        untracked = [item["path"] for item in status["files"] if item["indexStatus"] == "?"]
        ignored = sum(1 for item in status["files"] if item["indexStatus"] == "!")
        return {
            "branch": None if status["branch"] == "HEAD" else status["branch"],
            "changedCount": len(changed),
            "changed": changed[:MANAGED_STATUS_FILES],
            "untrackedCount": len(untracked),
            "untracked": untracked[:MANAGED_STATUS_FILES],
            "ignoredCount": ignored,
            "activeAgentCount": anyio.from_thread.run_sync(self._active_agent_count, inside),
        }

    def _active_agent_count(self, workspace_ids: set[str]) -> int:
        if self.manager is None:
            return 0
        return sum(len(self.manager.active_agents(workspace_id)) for workspace_id in workspace_ids)

    def _remove_managed(self, path: str, force: bool, stop_agents: bool) -> None:
        repo, trees, destination = self._managed(path)
        self._remove_tree(repo, trees, destination, force, stop_agents=stop_agents)

    def _managed(self, path: str) -> tuple[GitRepository, GitWorktrees, Path]:
        """The main repository of the managed worktree at ``path``, found from
        the worktree itself."""
        root = self.managed_root()
        candidate = Path(path)
        if not candidate.is_absolute() or candidate.is_symlink():
            raise ValueError("Worktree path must be an absolute path to a folder")
        destination = candidate.resolve()
        if destination.parent.parent != root.resolve():
            raise ValueError("Only worktrees Cairnly made under ~/.cairnly-workspaces/worktrees can be managed here")
        tree = GitRepository(destination)
        trees = GitWorktrees(tree, self.home)
        for item in trees.list():
            if item["bare"] or Path(item["path"]) == destination:
                continue
            try:
                main = GitRepository(item["path"])
            except Exception:
                continue
            if main.git_dir == tree.common_dir:
                return main, GitWorktrees(main, self.home), destination
        raise GitError("The worktree's main repository was not found; remove it from that repository")

    async def _registrations(self) -> list[WorkspaceRow]:
        return await self.store.list(include_internal=True)

    async def _quiesce(self, workspace_id: str, force: bool) -> None:
        if self.manager is not None:
            await self.manager.quiesce_workspace(workspace_id, force=force)
        elif self.registry is not None:
            await self.registry.dispose(workspace_id)
