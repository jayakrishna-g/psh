"""Runtime-owned MR caches, checkout discovery, and non-destructive refresh."""

from __future__ import annotations

import builtins
import hashlib
import os
import re
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote, urlsplit

import anyio
import anyio.from_thread
from starlette.concurrency import run_in_threadpool

from local_runtime.git.clone import (
    clone_repository,
    clone_url,
    credential_environment,
    network_git,
    project_path,
)
from local_runtime.git.lifecycle import WorktreeLifecycle
from local_runtime.git.service import (
    GitError,
    GitRepository,
    GitUnavailableError,
    normalize_remote,
    repository_locks,
    valid_ref,
)
from local_runtime.git.worktrees import GitWorktrees, worktree_id
from local_runtime.schemas.workspace import WorkspaceRow

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager
    from local_runtime.persistence.sql.workspace_store import WorkspaceStore
    from local_runtime.workspace.registry import WorkspaceRegistry


def repository_url(value: str) -> str:
    parsed = urlsplit(value)
    project = project_path(unquote(parsed.path, errors="strict").strip("/").removesuffix(".git"))
    return clone_url(value, f"{parsed.scheme}://{parsed.netloc}", project)


def repository_key(url: str) -> str:
    remote = normalize_remote("origin", url)
    if remote is None:
        raise ValueError("Invalid GitLab repository URL")
    return hashlib.sha256(f"{remote['host']}/{remote['projectPath']}".encode()).hexdigest()[:16]


def positive_id(value: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 < value < 2**53:
        raise ValueError("Invalid GitLab project or merge request ID")
    return value


class MrCheckouts:
    def __init__(
        self,
        store: WorkspaceStore,
        root: Path,
        manager: SessionManager | None = None,
        registry: WorkspaceRegistry | None = None,
        home: Path | None = None,
        data_root: Path | None = None,
    ) -> None:
        self.store = store
        self.root = root.resolve()
        self.home = (home or Path.home()).resolve()
        self.lifecycle = WorktreeLifecycle(store, manager, registry, self.home, data_root)

    def _roots(self, legacy_root: str | None) -> builtins.list[Path]:
        roots = [self.root, self.home / ".cairnly" / "mr-checkouts"]
        if legacy_root:
            path = Path(legacy_root)
            if not path.is_absolute() or path.name != "mr-checkouts" or "\0" in legacy_root:
                raise ValueError("Invalid legacy MR checkout root")
            roots.append(path.resolve())
        return list(dict.fromkeys(root.resolve() for root in roots))

    def _cache(self, path: Path, url: str | None = None) -> GitRepository:
        if path.resolve() != path or path.is_symlink() or (path / ".git").is_symlink():
            raise GitError("MR cache cannot be a symlink")
        repo = GitRepository(path)
        if (
            repo.root != path.resolve()
            or repo.git_dir != path.resolve() / ".git"
            or repo.git_dir != repo.common_dir
        ):
            raise GitError("MR cache is not its own primary repository")
        raw = repo.run(["remote", "get-url", "origin"])[0].strip()
        if normalize_remote("origin", raw) is None:
            raise GitError("MR cache has no valid origin identity")
        if url and repository_key(raw) != repository_key(url):
            raise GitError("MR cache belongs to a different repository")
        return repo

    def _location(
        self, cache: Path, destination: Path, project_id: int, mr_iid: int
    ) -> dict[str, Any]:
        repo = self._cache(cache)
        if destination.is_symlink():
            raise GitError("MR checkout cannot be a symlink")
        target = GitRepository(destination)
        if target.root != destination.resolve() or target.common_dir != repo.common_dir:
            raise GitError("MR checkout repository identity changed")
        GitWorktrees(repo, self.home)._registered(destination.resolve())
        identity = repo.identity()
        remote = next(item for item in identity["remotes"] if item["name"] == "origin")
        checkout_id = worktree_id(target)
        return {
            "projectId": project_id,
            "mrIid": mr_iid,
            "worktreePath": str(destination.resolve()),
            "cacheRepoPath": str(cache.resolve()),
            "exists": True,
            "checkoutId": checkout_id,
            "cloneUrl": remote["url"],
        }

    def _list(self, legacy_root: str | None = None, url: str | None = None) -> builtins.list[dict[str, Any]]:
        wanted = repository_key(repository_url(url)) if url else None
        locations = {}
        for root in self._roots(legacy_root):
            directory = root / "wt"
            if not directory.exists():
                continue
            if directory.resolve() != directory:
                raise GitError("MR checkout directory cannot be a symlink")
            for index, path in enumerate(directory.iterdir()):
                if index >= 2000:
                    raise GitError("Too many MR checkouts to inspect")
                match = re.fullmatch(r"(?:([a-f0-9]{16})-)?([1-9][0-9]*)-([1-9][0-9]*)", path.name)
                if (
                    not match
                    or not path.is_dir()
                    or path.is_symlink()
                    or not (path / ".git").is_file()
                ):
                    continue
                digest, project_id, mr_iid = match.groups()
                if wanted is not None and digest is not None and digest != wanted:
                    continue
                cache = root / "repo-cache" / (f"{digest}-{project_id}" if digest else project_id)
                try:
                    location = self._location(cache, path, int(project_id), int(mr_iid))
                except GitUnavailableError:
                    raise
                except (GitError, OSError, ValueError):
                    # Stale caches are not actionable checkouts. Preserve their
                    # files without preventing healthy repositories from opening.
                    continue
                key = repository_key(location["cloneUrl"])
                if digest and key != digest:
                    continue
                if wanted is None or wanted == key:
                    locations[location["worktreePath"]] = location
        return list(locations.values())

    async def list(
        self, legacy_root: str | None = None, url: str | None = None
    ) -> builtins.list[dict[str, Any]]:
        return await run_in_threadpool(self._list, legacy_root, url)

    async def _register_cache(self, path: str, key: str) -> WorkspaceRow:
        return await self.store.upsert(path, workspace_key=f"cairnly-internal:mr-cache:{key}")

    async def start(self, request: dict[str, Any]) -> dict[str, Any]:
        return await run_in_threadpool(self._start, request)

    def _fetch(
        self, repo: GitRepository, url: str, token: str | None, mr_iid: int, branch: str | None
    ) -> tuple[str, str]:
        source = f"refs/merge-requests/{mr_iid}/head"
        remote_ref = f"refs/remotes/cairnly/mr-{mr_iid}"
        _, code = network_git(
            repo.root,
            ["ls-remote", "--exit-code", "--refs", "--", url, source],
            url,
            token,
            allowed=(0, 2),
        )
        fetched_from = "mr-ref"
        if code == 2:
            if branch is None:
                raise GitError("MR ref is unavailable and no source branch was provided")
            source = f"refs/heads/{branch}"
            fetched_from = "source-branch"
        # Only an absent ref triggers fallback. Authentication and transport
        # failures never become a checkout of a different ref.
        network_git(
            repo.root, ["fetch", "--no-tags", "--", url, f"+{source}:{remote_ref}"], url, token
        )
        return remote_ref, fetched_from

    def _guard(self, repo: GitRepository, destination: Path) -> GitRepository:
        tree = GitWorktrees(repo, self.home)._registered(destination)
        if tree["locked"]:
            raise GitError("MR checkout is locked; unlock it before changing or removing it")
        target = GitRepository(destination)
        if target.common_dir != repo.common_dir or target.status(True)["files"]:
            raise GitError(
                "MR checkout contains modified, untracked or ignored files; files were preserved"
            )
        rows = anyio.from_thread.run(self.lifecycle._registrations)
        for row in rows:
            if Path(row.workspace_root).resolve().is_relative_to(destination):
                anyio.from_thread.run(self.lifecycle._quiesce, row.id, False)
        if target.status(True)["files"]:
            raise GitError(
                "MR checkout changed while preparing the operation; files were preserved"
            )
        return target

    def _refresh(self, repo: GitRepository, destination: Path, ref: str, branch: str | None) -> None:
        target = self._guard(repo, destination)
        current_branch = (
            target.run(["symbolic-ref", "--quiet", "--short", "HEAD"], allowed=(0, 1))[0].strip()
            or None
        )
        if current_branch != branch:
            raise GitError("MR checkout is on a different branch; the current branch was preserved")
        head = target.head_commit()
        if head is None:
            raise GitError("MR checkout has no commit; files were preserved")
        fetched = repo.run(["rev-parse", "--verify", f"{ref}^{{commit}}"])[0].strip()
        if head == fetched:
            return
        _, already_contains = target.run(
            ["merge-base", "--is-ancestor", fetched, head], allowed=(0, 1)
        )
        if already_contains == 0:
            return  # Local commits already contain this MR version; never reset them.
        _, fast_forward = target.run(["merge-base", "--is-ancestor", head, fetched], allowed=(0, 1))
        if fast_forward != 0:
            raise GitError(
                "MR checkout and remote have diverged; local commits were preserved. Merge or rebase explicitly."
            )
        target.run(
            ["-c", f"core.hooksPath={os.devnull}", "merge", "--ff-only", "--no-edit", fetched],
            timeout=120,
        )

    def _start(self, request: dict[str, Any]) -> dict[str, Any]:
        project_id, mr_iid = positive_id(request["projectId"]), positive_id(request["mrIid"])
        url = repository_url(request["cloneUrl"])
        token = request.get("token")
        credential_environment(url, token)
        branch = valid_ref(request["sourceBranch"]) if request.get("sourceBranch") else None
        if branch == "HEAD":
            raise ValueError("Invalid Git branch name")
        warnings = []
        key = repository_key(url)
        cache = self.root / "repo-cache" / f"{key}-{project_id}"
        destination = self.root / "wt" / f"{key}-{project_id}-{mr_iid}"
        # This lock covers first clone and serializes MRs sharing a cache before
        # a Git common directory exists. Every Git mutation then uses its common lock.
        with repository_locks.hold(cache):
            found = next(
                (
                    item
                    for item in self._list(request.get("legacyRoot"), url)
                    if item["projectId"] == project_id and item["mrIid"] == mr_iid
                ),
                None,
            )
            if found:
                cache, destination = Path(found["cacheRepoPath"]), Path(found["worktreePath"])
            repo = (
                self._cache(cache, url)
                if cache.exists()
                else clone_repository(url, cache, token, detach=True)
            )
            with repository_locks.hold(repo.common_dir):
                # Remove credentials left in old Desktop-created remote URLs.
                raw = repo.run(["remote", "get-url", "origin"])[0].strip()
                parsed = urlsplit(raw) if "://" in raw else None
                if parsed and (
                    parsed.username or parsed.password or parsed.query or parsed.fragment
                ):
                    repo.run(["remote", "set-url", "origin", url])
                source = anyio.from_thread.run(self._register_cache, str(cache), key)
                ref, fetched_from = self._fetch(repo, url, token, mr_iid, branch)
                metadata = {
                    "projectId": project_id,
                    "mrIid": mr_iid,
                    "cloneUrl": url,
                    "ref": ref,
                    "fetchedFrom": fetched_from,
                }
                if found:
                    self._refresh(repo, destination, ref, branch)
                    row = anyio.from_thread.run(self.store.upsert, str(destination))
                    existing = row.worktree or {}
                    if (
                        existing.get("gitCommonDir") != str(repo.common_dir)
                        or existing.get("path") != str(destination)
                        or existing.get("worktreeId") != found["checkoutId"]
                    ):
                        existing = {}
                    tree = GitWorktrees(repo, self.home)._registered(destination)
                    descriptor = {
                        "sourceWorkspaceId": source.id,
                        "sourceWorkspaceRoot": str(cache),
                        "gitCommonDir": str(repo.common_dir),
                        "path": str(destination),
                        "workspaceName": f"MR !{mr_iid}",
                        "branch": branch or "",
                        "baseRef": tree["head"],
                        "creationId": found["checkoutId"],
                        **existing,
                        "mergeRequest": metadata,
                        "worktreeId": worktree_id(GitRepository(destination)),
                    }
                    row = anyio.from_thread.run(self.store.set_worktree, row.id, descriptor)
                else:
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    if destination.parent.resolve() != destination.parent:
                        raise GitError("MR checkout directory cannot be a symlink")
                    rows = anyio.from_thread.run(self.lifecycle._registrations)
                    previous = next(
                        (row for row in rows if Path(row.workspace_root).resolve() == destination),
                        None,
                    )
                    result = self.lifecycle._create(
                        source,
                        {
                            "workspaceName": f"MR !{mr_iid}",
                            "branchName": branch,
                            "location": str(destination),
                            "baseRef": ref,
                            "allowExistingBranch": True,
                        },
                        merge_request=metadata,
                        detached=branch is None,
                        reopen_workspace_id=previous.id if previous else None,
                    )
                    row = anyio.from_thread.run(self.store.get, result["workspaceId"])
                    # An existing local branch can contain work from a previous
                    # checkout. Advance only when it is safe; never replace it.
                    warnings = result["warnings"]
                    if not result["gitWorktree"]["locked"]:
                        try:
                            self._refresh(repo, destination, ref, branch)
                        except GitError as exc:
                            raise GitError(f"{exc} Worktree preserved at {destination}.") from exc
                location = self._location(cache, destination, project_id, mr_iid)
                return {
                    **location,
                    "workspaceId": row.id,
                    "ref": ref,
                    "fetchedFrom": fetched_from,
                    "warnings": warnings,
                }

    async def remove(self, checkout_id: str, legacy_root: str | None = None) -> None:
        await run_in_threadpool(self._remove, checkout_id, legacy_root)

    def _remove(self, checkout_id: str, legacy_root: str | None) -> None:
        location = next(
            (item for item in self._list(legacy_root) if item["checkoutId"] == checkout_id), None
        )
        if location is None:
            raise KeyError("MR checkout not found; refresh its location before removing it")
        repo = self._cache(Path(location["cacheRepoPath"]), location["cloneUrl"])
        destination = Path(location["worktreePath"])
        with repository_locks.hold(repo.common_dir):
            current = self._location(
                repo.root, destination, location["projectId"], location["mrIid"]
            )
            if current["checkoutId"] != checkout_id:
                raise GitError("MR checkout was replaced; refresh before removing it")
            target = self._guard(repo, destination)
            ref = f"refs/remotes/cairnly/mr-{location['mrIid']}"
            _, contained = target.run(["merge-base", "--is-ancestor", "HEAD", ref], allowed=(0, 1))
            if contained != 0:
                raise GitError(
                    "MR checkout contains local commits absent from the fetched MR; commits were preserved"
                )
            # Shared removal guards Git identity, ignored files and locks again.
            # Registration/chat history stays available for reopening.
            GitWorktrees(repo, self.home).remove(str(destination))
