"""Project-folder transfer for hand-off.

The target Runtime decides where a project goes (see ``projects``): a project
it has held before is updated in that folder, anything else gets a fresh copy
under its data root. The source packs its workspace into a gzip tarball:

``files/<path>``
    The working tree. For a Git repository this is every tracked and
    untracked-but-not-ignored file, unless ignored files were requested;
    for any other folder, every file.
``files/.git/...``
    ``create`` mode only: the repository itself, so the copy is a full
    checkout with history, stashes and remotes. A linked worktree is converted
    into a standalone repository (its own ``HEAD`` and index, without the
    other worktrees' metadata).
``git.bundle``
    ``update`` mode only: the commits reachable from ``HEAD`` that the
    destination checkout reported it is missing.
``handoff-files.json``
    The manifest: format, project ID and name, source branch and ``HEAD``.

An update moves a Git checkout to the source branch and commit, mirrors the
working tree, and keeps refs under ``refs/cairnly/handoff/`` for destination work
it moved aside; untracked or ignored files it overwrites are copied to
``<data>/handoff/backups/``. A plain folder is mirrored too; files changed
there since the last transfer go to the same backup folder first. Member
names are validated before any of this touches the disk.
"""

from __future__ import annotations

import os
import re
import shutil
import socket
import stat
import tarfile
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import structlog

from local_runtime.git.service import (
    GitError,
    GitRepository,
    GitUnavailableError,
    NotRepositoryError,
    run_git,
    valid_ref,
)
from local_runtime.handoff.archive import (
    HandoffError,
    Skipped,
    add_json,
    add_path,
    contained_path,
    open_archive,
    read_json,
    rebased_members,
    remove_quietly,
    skipping_data_filter,
)
from local_runtime.handoff.projects import (
    HandoffProject,
    HandoffProjects,
    SyncedFiles,
    project_name,
    validate_project_id,
)
from local_runtime.handoff.schemas import (
    HandoffFilesExportRequest,
    HandoffFilesMode,
    HandoffFilesResult,
    HandoffPlan,
    HandoffProjectGit,
    HandoffProjectInfo,
)
from local_runtime.persistence.files.atomic import atomic_replace

logger = structlog.get_logger(__name__)

FILES_FORMAT = "cairnly.handoff-files/v1"
FILES_MANIFEST = "handoff-files.json"
FILES_PREFIX = "files/"
GIT_BUNDLE = "git.bundle"
BACKUP_REF_PREFIX = "refs/cairnly/handoff"
_INCOMING_REF = f"{BACKUP_REF_PREFIX}/incoming"

_SHA_RE = re.compile(r"^[0-9a-f]{40}(?:[0-9a-f]{24})?$")
_MAX_KNOWN_COMMITS = 2000
_GIT_LIST_TIMEOUT = 300
_GIT_TRANSFER_TIMEOUT = 1800
_GIT_LIST_OUTPUT = 512 * 1024 * 1024

# State that belongs to one worktree rather than to the repository. When a
# linked worktree becomes a standalone repository these come from its private
# Git directory instead of the shared one.
_WORKTREE_PRIVATE_FILES = (
    "HEAD",
    "index",
    "ORIG_HEAD",
    "FETCH_HEAD",
    "MERGE_HEAD",
    "MERGE_MSG",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "logs/HEAD",
    "config.worktree",
)
_WORKTREE_PRIVATE_DIRS = ("refs/bisect", "refs/worktree", "refs/rewritten")


def _stamp() -> str:
    return datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")


def _open_repository(path: Path) -> GitRepository | None:
    try:
        return GitRepository(path)
    except (NotRepositoryError, GitUnavailableError):
        return None
    except GitError:
        return None


def _checkout_at(folder: Path) -> GitRepository | None:
    """The Git checkout rooted exactly at ``folder``, if there is one."""

    repo = _open_repository(folder)
    return repo if repo is not None and repo.root == folder else None


def _known_commits(repo: GitRepository) -> list[str]:
    output, _ = repo.run(
        ["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/remotes"],
        timeout=_GIT_LIST_TIMEOUT,
    )
    commits: list[str] = []
    head = repo.head_commit()
    if head:
        commits.append(head)
    for line in output.splitlines():
        value = line.strip()
        if _SHA_RE.match(value) and value not in commits:
            commits.append(value)
        if len(commits) >= _MAX_KNOWN_COMMITS:
            break
    return commits


def _root_commits(repo: GitRepository) -> list[str]:
    if repo.head_commit() is None:
        return []
    output, _ = repo.run(["rev-list", "--max-parents=0", "HEAD"], timeout=_GIT_LIST_TIMEOUT)
    return [line.strip() for line in output.splitlines() if _SHA_RE.match(line.strip())][:20]


def _is_dirty(repo: GitRepository) -> bool:
    output, _ = repo.run(
        ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
        timeout=_GIT_LIST_TIMEOUT,
    )
    return bool(output.strip("\0\n"))


def _existing_root(workspace_root: str) -> Path:
    try:
        root = Path(workspace_root).resolve(strict=True)
    except FileNotFoundError as exc:
        raise HandoffError(
            "handoff_workspace_missing",
            f"The project folder {workspace_root} no longer exists",
            status_code=409,
        ) from exc
    if not root.is_dir():
        raise HandoffError(
            "handoff_workspace_missing", f"{workspace_root} is not a folder", status_code=409
        )
    return root


# ---------------------------------------------------------------------------
# Source: describe; target: plan
# ---------------------------------------------------------------------------


def describe_project(workspace_root: str, projects: HandoffProjects) -> HandoffProjectInfo:
    """The hand-off identity of a workspace folder on this host."""

    root = _existing_root(workspace_root)
    project = projects.ensure_for(root)
    checkout = _checkout_at(root)
    git: HandoffProjectGit | None = None
    if checkout is not None:
        branch, code = checkout.run(["symbolic-ref", "--quiet", "--short", "HEAD"], allowed=(0, 1))
        git = HandoffProjectGit(
            branch=branch.strip() if code == 0 else None,
            head=checkout.head_commit(),
            dirty=_is_dirty(checkout),
            root_commits=_root_commits(checkout),
        )
    return HandoffProjectInfo(
        project_id=project.project_id,
        name=project_name(root.name),
        path=str(root),
        hostname=socket.gethostname(),
        git=git,
    )


def _related(destination_roots: list[str], source_roots: list[str]) -> bool:
    # An unborn repository has no root yet; anything can build on it.
    return not destination_roots or not source_roots or bool(set(destination_roots) & set(source_roots))


def plan_destination(
    projects: HandoffProjects,
    project_id: str,
    name: str,
    root_commits: list[str] | None,
) -> HandoffPlan:
    """Where this host keeps ``project_id`` and how an incoming copy lands there.

    ``root_commits`` is ``None`` when the source is not a Git checkout. A
    remembered folder is updated when it is still there and still the same
    kind of project; otherwise a fresh copy goes to a new managed folder.
    """

    project = projects.load(validate_project_id(project_id))
    hostname = socket.gethostname()
    if project is not None:
        folder = Path(project.path)
        if folder.is_dir() and not folder.is_symlink():
            checkout = _checkout_at(folder)
            if root_commits is not None and checkout is not None:
                if _related(_root_commits(checkout), root_commits):
                    return HandoffPlan(
                        project_id=project_id,
                        path=str(folder),
                        mode="update",
                        origin=project.origin,
                        hostname=hostname,
                        known_commits=_known_commits(checkout),
                    )
            elif root_commits is None and checkout is None:
                return HandoffPlan(
                    project_id=project_id,
                    path=str(folder),
                    mode="update",
                    origin=project.origin,
                    hostname=hostname,
                )
    return HandoffPlan(
        project_id=project_id,
        path=str(projects.new_managed_path(project_id, name)),
        mode="create",
        origin=False,
        hostname=hostname,
    )


# ---------------------------------------------------------------------------
# Source: pack
# ---------------------------------------------------------------------------


def _relative(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


def _walk(root: Path, base: Path, *, skip_git_in: frozenset[Path] = frozenset()) -> list[str]:
    """Every file, symlink and empty directory below ``base`` (no link follow).

    ``.git`` entries directly inside ``skip_git_in`` directories (the checkout
    itself and its submodules) are left to the caller.
    """

    entries: list[str] = []
    for directory, dirnames, filenames in os.walk(base, followlinks=False):
        current = Path(directory)
        if current in skip_git_in:
            dirnames[:] = [name for name in dirnames if name != ".git"]
            filenames = [name for name in filenames if name != ".git"]
        # os.walk lists directory symlinks in dirnames but never descends them;
        # archive them as links.
        for name in list(dirnames):
            if (current / name).is_symlink():
                dirnames.remove(name)
                filenames.append(name)
        dirnames.sort()
        for name in sorted(filenames):
            entries.append(_relative(current / name, root))
        if not dirnames and not filenames and current != root:
            entries.append(_relative(current, root))
    return entries


def _submodules(root: Path) -> list[str]:
    """Paths of submodule checkouts (gitlinks) below ``root``."""

    output, _ = run_git(
        root, ["ls-files", "-z", "--stage"], timeout=_GIT_LIST_TIMEOUT, max_output=_GIT_LIST_OUTPUT
    )
    paths: list[str] = []
    for record in output.split("\0"):
        meta, _, name = record.partition("\t")
        if meta.startswith("160000 ") and name and (root / name).is_dir():
            paths.append(name)
    return paths


def _git_entries(root: Path, submodules: list[str]) -> list[str]:
    """Tracked plus untracked-but-not-ignored paths below ``root``."""

    output, _ = run_git(
        root,
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        timeout=_GIT_LIST_TIMEOUT,
        max_output=_GIT_LIST_OUTPUT,
    )
    nested = frozenset(root / name for name in submodules)
    entries: list[str] = []
    seen: set[str] = set()
    for name in output.split("\0"):
        if not name or name in seen:
            continue
        seen.add(name)
        path = root / name
        if not os.path.lexists(path):
            # Deleted in the working tree but still in the index.
            continue
        if path.is_dir() and not path.is_symlink():
            # A submodule checkout: carry its working tree as files.
            entries.extend(_walk(root, path, skip_git_in=nested))
        else:
            entries.append(name)
    return entries


def _submodule_repository_travels(root: Path, submodule: str) -> bool:
    """Whether a submodule's ``.git`` pointer still works in a full copy.

    A relative ``gitdir:`` into this checkout's own ``.git`` (outside
    ``worktrees/``) does, because the copy carries that directory. A pointer
    from a linked worktree, an absolute pointer, or an embedded repository
    would dangle or duplicate state, so those submodules travel as files.
    """

    pointer = root / submodule / ".git"
    if not pointer.is_file() or pointer.is_symlink():
        return False
    text = pointer.read_text(encoding="utf-8", errors="replace").strip()
    if not text.startswith("gitdir:"):
        return False
    target = text[len("gitdir:") :].strip()
    if not target or os.path.isabs(target):
        return False
    resolved = (pointer.parent / target).resolve()
    git_dir = root / ".git"
    if not git_dir.is_dir() or git_dir.is_symlink():
        return False
    git_dir = git_dir.resolve()
    return resolved.is_relative_to(git_dir) and not resolved.is_relative_to(git_dir / "worktrees")


def _add_repository(tar: tarfile.TarFile, repo: GitRepository, warnings: list[str]) -> None:
    """Archive the repository as ``files/.git`` (a linked worktree made standalone)."""

    common = repo.common_dir
    private = repo.git_dir
    linked = private != common
    for directory, dirnames, filenames in os.walk(common, followlinks=False):
        current = Path(directory)
        relative_dir = current.relative_to(common)
        if relative_dir == Path("."):
            dirnames[:] = [name for name in dirnames if name != "worktrees"]
        dirnames.sort()
        for name in sorted(filenames):
            relative = (relative_dir / name).as_posix()
            if name.endswith(".lock") or name == "gc.pid":
                continue
            if linked and (
                relative in _WORKTREE_PRIVATE_FILES
                or relative.startswith(tuple(f"{item}/" for item in _WORKTREE_PRIVATE_DIRS))
            ):
                continue
            add_path(tar, current / name, f"{FILES_PREFIX}.git/{relative}", warnings)
    if linked:
        for relative in _WORKTREE_PRIVATE_FILES:
            source = private / relative
            if source.is_file():
                add_path(tar, source, f"{FILES_PREFIX}.git/{relative}", warnings)
    if (common / "objects" / "info" / "alternates").is_file():
        warnings.append(
            "The repository borrows objects from another repository (alternates); "
            "the copy may be missing history."
        )


def _create_bundle(
    repo: GitRepository,
    known_commits: list[str],
    directory: Path,
) -> Path | None:
    """A bundle of ``HEAD`` minus what the destination has, or ``None`` if empty."""

    have: list[str] = []
    for commit in known_commits:
        if not _SHA_RE.match(commit) or commit in have:
            continue
        _, code = repo.run(["cat-file", "-e", f"{commit}^{{commit}}"], allowed=(0, 1, 128))
        if code == 0:
            have.append(commit)
    revisions = "\n".join(["HEAD", *(f"^{commit}" for commit in have)]) + "\n"
    count, _ = repo.run(
        ["rev-list", "--count", "--stdin"],
        input_text=revisions,
        timeout=_GIT_LIST_TIMEOUT,
    )
    if int(count.strip() or "0") == 0:
        return None
    bundle = directory / GIT_BUNDLE
    repo.run(
        ["bundle", "create", "--quiet", str(bundle), "--stdin"],
        input_text=revisions,
        timeout=_GIT_TRANSFER_TIMEOUT,
    )
    return bundle


def _file_state(path: Path) -> list[int] | None:
    """``[size, mtime_ns]`` of a regular file, else ``None``."""

    try:
        info = path.lstat()
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return None
    return [info.st_size, info.st_mtime_ns]


def _matches_member(state: list[int] | None, member: tarfile.TarInfo) -> bool:
    """A file on disk that is the archived file (archives keep whole seconds)."""

    return state is not None and state[0] == member.size and state[1] // 1_000_000_000 == int(member.mtime)


def pack_workspace(
    workspace_root: str,
    request: HandoffFilesExportRequest,
    output: Path,
    projects: HandoffProjects,
) -> dict[str, Any]:
    """Write the workspace tarball to ``output``; return its manifest."""

    root = _existing_root(workspace_root)
    project = projects.ensure_for(root)
    repo = _open_repository(root)
    is_repo_root = repo is not None and repo.root == root
    warnings: list[str] = []
    git: dict[str, Any] = {"kind": "none"}
    if is_repo_root:
        assert repo is not None
        branch, code = repo.run(["symbolic-ref", "--quiet", "--short", "HEAD"], allowed=(0, 1))
        git = {
            "kind": "full" if request.mode == "create" else "bundle",
            "branch": branch.strip() if code == 0 else None,
            "head": repo.head_commit(),
            "root_commits": _root_commits(repo),
            "linked_worktree": repo.git_dir != repo.common_dir,
            "bundle": False,
        }

    submodules = _submodules(root) if repo is not None else []
    if repo is not None and not request.include_ignored:
        entries = _git_entries(root, submodules)
    else:
        skip = frozenset([root / name for name in submodules] + ([root] if is_repo_root else []))
        entries = _walk(root, root, skip_git_in=skip)
    for submodule in submodules:
        # A submodule's own repository only travels inside a full copy of
        # this checkout; an update keeps the destination's.
        if request.mode == "create" and is_repo_root and _submodule_repository_travels(root, submodule):
            entries.append(f"{submodule}/.git")
        elif request.mode == "create":
            warnings.append(
                f"Submodule {submodule} was copied without its repository; run "
                f"`git submodule update --init {submodule}` there to restore it."
            )
        else:
            warnings.append(
                f"Submodule {submodule} keeps the destination's own repository; "
                "commits made inside it here are not sent."
            )

    files = 0
    synced: SyncedFiles = {}
    with tempfile.TemporaryDirectory(prefix="cairnly-handoff-", dir=output.parent) as scratch:
        with tarfile.open(output, "w:gz", compresslevel=3) as tar:
            for name in entries:
                if add_path(tar, root / name, f"{FILES_PREFIX}{name}", warnings):
                    files += 1
                    state = _file_state(root / name)
                    if state is not None:
                        synced[name] = state
            if is_repo_root and repo is not None:
                if request.mode == "create":
                    _add_repository(tar, repo, warnings)
                elif git["head"]:
                    bundle = _create_bundle(repo, request.known_commits, Path(scratch))
                    if bundle is not None:
                        tar.add(str(bundle), arcname=GIT_BUNDLE, recursive=False)
                        git["bundle"] = True
            manifest = {
                "format": FILES_FORMAT,
                "mode": request.mode,
                "project_id": project.project_id,
                "name": project_name(root.name),
                "source_root": str(root),
                "files": files,
                "git": git,
                "warnings": warnings,
            }
            add_json(tar, FILES_MANIFEST, manifest)
    if git["kind"] == "none":
        # The baseline a later hand-back compares this folder against.
        project.synced = synced
        projects.save(project)
    return manifest


# ---------------------------------------------------------------------------
# Target: unpack
# ---------------------------------------------------------------------------


def _read_manifest(tar: tarfile.TarFile) -> dict[str, Any]:
    manifest = read_json(tar, FILES_MANIFEST)
    if manifest.get("format") != FILES_FORMAT:
        raise HandoffError(
            "handoff_archive_unsupported",
            "This Runtime does not understand the hand-off archive; update Cairnly on both machines",
        )
    validate_project_id(manifest.get("project_id"))
    if not isinstance(manifest.get("name"), str):
        raise HandoffError("handoff_archive_invalid", "The hand-off archive has no project name")
    git = manifest.get("git")
    if not isinstance(git, dict) or git.get("kind") not in {"none", "full", "bundle"}:
        raise HandoffError("handoff_archive_invalid", "The hand-off archive has no Git summary")
    head = git.get("head")
    if head is not None and (not isinstance(head, str) or not _SHA_RE.match(head)):
        raise HandoffError("handoff_archive_invalid", "The hand-off archive has an invalid commit")
    roots = git.get("root_commits", [])
    if not isinstance(roots, list) or not all(isinstance(root, str) and _SHA_RE.match(root) for root in roots):
        raise HandoffError("handoff_archive_invalid", "The hand-off archive has invalid commits")
    branch = git.get("branch")
    if branch is not None:
        try:
            valid_ref(str(branch))
        except ValueError as exc:
            raise HandoffError("handoff_archive_invalid", "The hand-off archive has an invalid branch") from exc
    return manifest


def _not_git(name: str) -> bool:
    return name != ".git" and not name.startswith(".git/")


def _incoming(tar: tarfile.TarFile, warnings: list[str], *, with_git: bool) -> list[tarfile.TarInfo]:
    """The project's members with safe relative names; unsafe ones become warnings."""

    skipped: Skipped = []
    members = rebased_members(
        tar.getmembers(),
        FILES_PREFIX,
        keep=(lambda _name: True) if with_git else _not_git,
        skipped=skipped,
    )
    warnings.extend(f"Skipped {name}: {reason}" for name, reason in skipped)
    return members


def _extract(
    tar: tarfile.TarFile,
    members: list[tarfile.TarInfo],
    destination: Path,
    warnings: list[str],
) -> tuple[int, set[str]]:
    """Extract ``members``; return the project file count and skipped names."""

    skipped: Skipped = []
    tar.extractall(destination, members=members, filter=skipping_data_filter(skipped))
    warnings.extend(f"Skipped {name}: {reason}" for name, reason in skipped)
    skipped_names = {name for name, _ in skipped}
    # Count project files only; a copied repository adds thousands of objects.
    files = sum(
        1
        for member in members
        if not member.isdir() and member.name not in skipped_names and _not_git(member.name)
    )
    return files, skipped_names


def _synced_after(destination: Path, members: list[tarfile.TarInfo], skipped: set[str]) -> SyncedFiles:
    synced: SyncedFiles = {}
    for member in members:
        if member.isfile() and member.name not in skipped and _not_git(member.name):
            state = _file_state(destination / member.name)
            if state is not None:
                synced[member.name] = state
    return synced


def _create(
    tar: tarfile.TarFile, manifest: dict[str, Any], destination: Path
) -> tuple[HandoffFilesResult, SyncedFiles]:
    if os.path.lexists(destination) and not (
        destination.is_dir() and not destination.is_symlink() and not any(destination.iterdir())
    ):
        raise HandoffError(
            "handoff_destination_not_empty",
            f"{destination} already exists and is not empty",
            status_code=409,
        )
    destination.parent.mkdir(parents=True, exist_ok=True)
    warnings: list[str] = list(manifest.get("warnings") or [])
    staging = Path(
        tempfile.mkdtemp(prefix=f".{destination.name}.cairnly-handoff-", dir=destination.parent)
    )
    try:
        members = _incoming(tar, warnings, with_git=True)
        files, skipped = _extract(tar, members, staging, warnings)
        git = manifest["git"]
        if git["kind"] == "full" and (staging / ".git").is_dir():
            # A converted worktree or submodule may carry settings that only
            # made sense beside its old repository.
            try:
                run_git(staging, ["config", "core.bare", "false"])
                run_git(staging, ["config", "--unset", "core.worktree"], allowed=(0, 5))
            except GitError as exc:
                warnings.append(f"Could not adjust the copied repository's settings: {exc}")
        if os.path.lexists(destination):
            destination.rmdir()
        atomic_replace(staging, destination)
    except BaseException:
        remove_quietly(staging)
        raise
    synced = _synced_after(destination, members, skipped)
    result = HandoffFilesResult(
        workspace_root=str(destination),
        mode="create",
        files=files,
        branch=manifest["git"].get("branch"),
        head=manifest["git"].get("head"),
        warnings=warnings,
    )
    return result, synced


def _tracked(root: Path) -> set[str]:
    output, _ = run_git(
        root, ["ls-files", "-z"], timeout=_GIT_LIST_TIMEOUT, max_output=_GIT_LIST_OUTPUT
    )
    return {name for name in output.split("\0") if name}


def _branch_checked_out_elsewhere(root: Path, branch: str) -> str | None:
    output, _ = run_git(root, ["worktree", "list", "--porcelain"])
    current: str | None = None
    for line in output.splitlines():
        if line.startswith("worktree "):
            current = line[len("worktree ") :]
        elif line == f"branch refs/heads/{branch}" and current is not None:
            if Path(current).resolve() != root:
                return current
    return None


def _move_checkout(
    root: Path,
    tar: tarfile.TarFile,
    git: dict[str, Any],
    stamp: str,
    backups: list[str],
) -> None:
    """Fetch the incoming commits and point the checkout at the source ``HEAD``."""

    head: str = git["head"]
    branch: str | None = git.get("branch")
    if branch:
        elsewhere = _branch_checked_out_elsewhere(root, branch)
        if elsewhere is not None:
            raise HandoffError(
                "handoff_branch_in_use",
                f"Branch {branch} is checked out in another worktree ({elsewhere})",
                status_code=409,
            )

    if git.get("bundle"):
        with tempfile.TemporaryDirectory(prefix="cairnly-handoff-") as scratch:
            member = tar.getmember(GIT_BUNDLE)
            if not member.isfile():
                raise HandoffError("handoff_archive_invalid", "The Git bundle is not a file")
            bundle = Path(scratch) / GIT_BUNDLE
            source = tar.extractfile(member)
            assert source is not None
            with bundle.open("wb") as output:
                while chunk := source.read(1024 * 1024):
                    output.write(chunk)
            try:
                run_git(root, ["bundle", "verify", "--quiet", str(bundle)], timeout=_GIT_LIST_TIMEOUT)
            except GitError as exc:
                raise HandoffError(
                    "handoff_git_bundle_unusable",
                    f"The destination is missing history the hand-off builds on: {exc}",
                    status_code=409,
                ) from exc
            run_git(
                root,
                ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", str(bundle), f"+HEAD:{_INCOMING_REF}"],
                timeout=_GIT_TRANSFER_TIMEOUT,
            )
        fetched, _ = run_git(root, ["rev-parse", "--verify", _INCOMING_REF])
        run_git(root, ["update-ref", "-d", _INCOMING_REF])
        if fetched.strip() != head:
            raise HandoffError("handoff_archive_invalid", "The Git bundle does not contain the source commit")
    else:
        _, code = run_git(root, ["cat-file", "-e", f"{head}^{{commit}}"], allowed=(0, 1, 128))
        if code != 0:
            raise HandoffError(
                "handoff_git_commit_missing",
                "The destination does not have the source commit and none was sent",
                status_code=409,
            )

    if branch:
        ref = f"refs/heads/{branch}"
        old_tip, code = run_git(root, ["rev-parse", "--verify", "--quiet", ref], allowed=(0, 1))
        old_tip = old_tip.strip() if code == 0 else ""
        if old_tip and old_tip != head:
            _, ancestor = run_git(root, ["merge-base", "--is-ancestor", old_tip, head], allowed=(0, 1))
            if ancestor != 0:
                backup = f"{BACKUP_REF_PREFIX}/{stamp}/{branch}"
                run_git(root, ["update-ref", backup, old_tip])
                backups.append(backup)
        run_git(root, ["update-ref", "-m", "cairnly hand-off", ref, head])
        run_git(root, ["symbolic-ref", "-m", "cairnly hand-off", "HEAD", ref])
    else:
        run_git(root, ["update-ref", "--no-deref", "-m", "cairnly hand-off", "HEAD", head])


def _is_dirty_tracked(root: Path) -> bool:
    output, _ = run_git(
        root,
        ["status", "--porcelain=v1", "-z", "--untracked-files=no"],
        timeout=_GIT_LIST_TIMEOUT,
    )
    return bool(output.strip("\0\n"))


def _clear_type_conflicts(root: Path, members: list[tarfile.TarInfo], warnings: list[str]) -> None:
    """Make room where the source turned a file into a directory, or back.

    Members whose path would leave ``root`` through a symlinked directory are
    dropped here; nothing outside the destination is ever removed.
    """

    for member in list(members):
        path = contained_path(root, member.name)
        if path is None:
            warnings.append(f"Skipped {member.name}: path leaves the destination")
            members.remove(member)
            continue
        if not os.path.lexists(path):
            continue
        is_real_dir = path.is_dir() and not path.is_symlink()
        if member.isdir() and not is_real_dir:
            path.unlink()
        elif not member.isdir() and is_real_dir:
            warnings.append(f"Skipped {member.name}: a folder with that name exists here")
            members.remove(member)


def _back_up(root: Path, names: list[str], backup_dir: Path, warnings: list[str]) -> list[str]:
    """Copy files about to be replaced or removed to ``backup_dir``."""

    copied = 0
    for name in names:
        source = contained_path(root, name)
        if source is None or not (source.is_file() or source.is_symlink()):
            continue
        target = backup_dir / name
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target, follow_symlinks=False)
            copied += 1
        except OSError as exc:
            warnings.append(f"Could not back up {name}: {exc.strerror or exc}")
    return [str(backup_dir)] if copied else []


def _remove(root: Path, names: list[str], warnings: list[str]) -> int:
    removed = 0
    for name in names:
        path = contained_path(root, name)
        if path is not None and (path.is_symlink() or path.is_file()):
            try:
                path.unlink()
                removed += 1
            except OSError as exc:
                warnings.append(f"Could not remove {name}: {exc.strerror or exc}")
    return removed


def _update_checkout(
    tar: tarfile.TarFile, manifest: dict[str, Any], destination: Path, backup_dir: Path
) -> HandoffFilesResult:
    git = manifest["git"]
    if _checkout_at(destination) is None:
        raise HandoffError(
            "handoff_destination_not_repository",
            f"{destination} is not the root of a Git checkout",
            status_code=409,
        )
    warnings: list[str] = list(manifest.get("warnings") or [])
    backups: list[str] = []
    stamp = _stamp()
    members = _incoming(tar, warnings, with_git=False)
    old_tracked = _tracked(destination)
    # Keep uncommitted tracked changes reachable before files are replaced.
    if _is_dirty_tracked(destination):
        stash, _ = run_git(destination, ["stash", "create", "cairnly hand-off: uncommitted work"])
        if stash.strip():
            backup = f"{BACKUP_REF_PREFIX}/{stamp}/uncommitted"
            run_git(destination, ["update-ref", backup, stash.strip()])
            backups.append(backup)
    # Git cannot recover untracked or ignored files; copy those the incoming
    # project would overwrite with something different.
    untracked = [
        member.name
        for member in members
        if not member.isdir()
        and member.name not in old_tracked
        and _file_state(destination / member.name) is not None
        and not _matches_member(_file_state(destination / member.name), member)
    ]
    backups.extend(_back_up(destination, untracked, backup_dir, warnings))
    _move_checkout(destination, tar, git, stamp, backups)

    _clear_type_conflicts(destination, members, warnings)
    files, _ = _extract(tar, members, destination, warnings)

    run_git(destination, ["reset", "--quiet", "--mixed"], timeout=_GIT_LIST_TIMEOUT)
    incoming = {member.name for member in members}
    deleted = _remove(destination, sorted((old_tracked | _tracked(destination)) - incoming), warnings)
    return HandoffFilesResult(
        workspace_root=str(destination),
        mode="update",
        files=files,
        deleted=deleted,
        branch=git.get("branch"),
        head=git.get("head"),
        backups=backups,
        warnings=warnings,
    )


def _update_folder(
    tar: tarfile.TarFile,
    manifest: dict[str, Any],
    destination: Path,
    previous: SyncedFiles,
    backup_dir: Path,
) -> tuple[HandoffFilesResult, SyncedFiles]:
    """Mirror a plain folder, backing up files changed here since the last transfer."""

    warnings: list[str] = list(manifest.get("warnings") or [])
    members = _incoming(tar, warnings, with_git=False)
    incoming = {member.name: member for member in members if member.isfile()}
    removed = sorted(name for name in previous if name not in incoming)

    def changed_here(name: str) -> bool:
        current = _file_state(destination / name)
        return current is not None and current != previous.get(name)

    at_risk = [
        name
        for name, member in incoming.items()
        if changed_here(name) and not _matches_member(_file_state(destination / name), member)
    ] + [name for name in removed if changed_here(name)]
    backups = _back_up(destination, at_risk, backup_dir, warnings)

    _clear_type_conflicts(destination, members, warnings)
    files, skipped = _extract(tar, members, destination, warnings)
    deleted = _remove(destination, removed, warnings)
    result = HandoffFilesResult(
        workspace_root=str(destination),
        mode="update",
        files=files,
        deleted=deleted,
        backups=backups,
        warnings=warnings,
    )
    return result, _synced_after(destination, members, skipped)


def unpack_workspace(archive: Path, projects: HandoffProjects, mode: HandoffFilesMode) -> HandoffFilesResult:
    """Put the project in ``archive`` where this host keeps it, and remember it."""

    with open_archive(archive) as tar:
        manifest = _read_manifest(tar)
        project_id: str = manifest["project_id"]
        git = manifest["git"]
        root_commits = git.get("root_commits", []) if git["kind"] != "none" else None
        with projects.locked(project_id):
            plan = plan_destination(projects, project_id, manifest["name"], root_commits)
            if plan.mode != mode:
                raise HandoffError(
                    "handoff_destination_changed",
                    "The destination changed while the hand-off was prepared; try again",
                    status_code=409,
                )
            destination = Path(plan.path)
            if mode == "create":
                result, synced = _create(tar, manifest, destination)
                projects.save(HandoffProject(
                    project_id=project_id,
                    path=str(destination),
                    origin=False,
                    synced=synced if git["kind"] == "none" else None,
                ))
                return result
            project = projects.load(project_id)
            assert project is not None
            if git["kind"] == "none":
                result, synced = _update_folder(
                    tar,
                    manifest,
                    destination,
                    project.synced or {},
                    projects.backup_dir(project_id, _stamp()),
                )
                project.synced = synced
            elif git.get("head"):
                result = _update_checkout(
                    tar, manifest, destination, projects.backup_dir(project_id, _stamp())
                )
            else:
                # A repository without commits yet: only its files can move.
                result, _ = _update_folder(
                    tar, manifest, destination, {}, projects.backup_dir(project_id, _stamp())
                )
            projects.save(project)
            return result
