"""Bounded repository discovery inside a registered workspace."""

import os
import re
import shutil
from collections import deque
from pathlib import Path, PurePosixPath

from local_runtime.git.service import (
    GitError,
    GitRepository,
    GitUnavailableError,
    NotRepositoryError,
)

DEFAULT_IGNORED_FOLDERS = ("node_modules",)
MAX_DIRECTORIES = 10_000
MAX_REPOSITORIES = 100


def select_repository(workspace_root: str, repository_path: str = ".") -> GitRepository:
    root = Path(workspace_root).resolve(strict=True)
    if repository_path == ".":
        return GitRepository(root)
    relative = PurePosixPath(repository_path)
    if (
        not repository_path
        or relative.is_absolute()
        or ".." in relative.parts
        or ".git" in relative.parts
        or "\\" in repository_path
        or re.match(r"^[A-Za-z]:", repository_path)
        or (os.name == "nt" and ":" in repository_path)
    ):
        raise ValueError("Expected a workspace-relative repository path")
    target = (root / relative).resolve(strict=True)
    if not target.is_relative_to(root):
        raise PermissionError("Repository is outside the workspace")
    repo = GitRepository(target, workspace_root=root)
    if repo.root != target:
        raise ValueError("Selected directory is not a repository root")
    return repo


def workspace_repositories(
    workspace_root: str,
    max_depth: int = 1,
    ignored_folders: list[str] | None = None,
    scan_repositories: list[str] | None = None,
) -> dict:
    if not -1 <= max_depth <= 100:
        raise ValueError("Repository scan depth must be between -1 and 100")
    if shutil.which("git") is None:
        return {"repositories": [], "truncated": False, "errors": [], "gitAvailable": False}
    ignored = {".git", *(DEFAULT_IGNORED_FOLDERS if ignored_folders is None else ignored_folders)}
    root = Path(workspace_root).resolve(strict=True)
    repositories = []
    errors = []
    seen = set()

    def add(path: Path, selector: str) -> None:
        try:
            repo = GitRepository(path)
            if repo.root in seen:
                return
            identity = repo.identity()
            seen.add(repo.root)
            repositories.append(
                {
                    "path": selector,
                    "name": repo.root.name,
                    "root": str(repo.root),
                    "branch": identity["branch"],
                    "detached": identity["detached"],
                    "repositoryId": identity["repositoryId"],
                }
            )
        except GitUnavailableError:
            raise
        except NotRepositoryError:
            pass
        except (GitError, OSError, ValueError) as exc:
            errors.append({"path": selector, "message": str(exc)})

    add(root, ".")
    truncated = False
    # Explicit roots take priority over the automatic scan budget. They share
    # the same containment validation as all repository-scoped Git operations.
    for selector in scan_repositories or []:
        if len(repositories) >= MAX_REPOSITORIES:
            truncated = True
            break
        try:
            selected = select_repository(str(root), selector)
            add(selected.root, selector)
        except GitUnavailableError:
            raise
        except (GitError, OSError, ValueError) as exc:
            errors.append({"path": selector, "message": str(exc)})

    pending = deque([(root, 0)])
    visited = 0
    while pending:
        if visited >= MAX_DIRECTORIES or len(repositories) >= MAX_REPOSITORIES:
            truncated = True
            break
        parent, depth = pending.popleft()
        visited += 1
        if depth and (parent / ".git").exists():
            add(parent, parent.relative_to(root).as_posix())
        if max_depth != -1 and depth >= max_depth:
            continue
        try:
            children = []
            with os.scandir(parent) as entries:
                for entry in entries:
                    if entry.name in ignored or not entry.is_dir(follow_symlinks=False):
                        continue
                    if visited + len(pending) + len(children) >= MAX_DIRECTORIES:
                        truncated = True
                        break
                    children.append(Path(entry.path))
            pending.extend((child, depth + 1) for child in sorted(children))
        except OSError:
            errors.append(
                {
                    "path": parent.relative_to(root).as_posix(),
                    "message": "Directory is not accessible",
                }
            )
    return {"repositories": repositories, "truncated": truncated, "errors": errors, "gitAvailable": True}
