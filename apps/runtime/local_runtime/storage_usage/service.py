"""Settings → Storage for this runtime's computer: the report, looking deeper
into a folder, the worktrees Cairnly made, and removing what nothing uses.

Walks and deletions run in worker threads; the event loop keeps serving
chats. The desktop asks the runtime of its Space, so the same page works for
this computer and for an SSH host.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import sys
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from anyio import to_thread

from local_runtime.git.worktrees import managed_worktrees_root
from local_runtime.runtime.log_files import feature_log
from local_runtime.settings import (
    VARIANT,
    RuntimeSettings,
    runtime_install_root,
    runtime_instance_logs_root,
    runtime_logs_dir,
    cairnly_home,
)
from local_runtime.storage_usage.classify import (
    annotate,
    categorize,
    find_node,
    is_legacy_home_leftover,
    is_within,
    same_path,
)
from local_runtime.storage_usage.cleanup import RemovalContext, StoragePaths, plan_removal
from local_runtime.storage_usage.instances import known_instances
from local_runtime.storage_usage.removal import RemovalJob, RemovalJobs
from local_runtime.storage_usage.scan import ScanLimits, measure, scan_tree
from local_runtime.version import get_runtime_version

if TYPE_CHECKING:
    from local_runtime.storage_usage.classify import KnownInstance

#: A report this fresh is reused when the page opens again.
REPORT_REUSE_SECONDS = 60
#: Other locations are summaries; scan one to look further.
OTHER_LOCATION_LIMITS = ScanLimits(max_depth=2)

ChatFacts = Callable[[], Awaitable[tuple[list[dict[str, Any]], list[dict[str, Any]]]]]


class RemovalRunningError(RuntimeError):
    pass


def legacy_runtime_home() -> Path | None:
    """The old layout's runtime folder (`~/.cairnly-runtime`), unless an override moved the runtime."""
    if os.getenv("CAIRNLY_RUNTIME_HOME"):
        return None
    variant = VARIANT.get("variant", "prod")
    suffix = "" if variant == "prod" else f"-{variant}"
    if sys.platform == "win32":
        local = os.getenv("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(local) / "Cairnly" / f"Runtime{suffix}"
    return Path.home() / f".cairnly-runtime{suffix}"


def storage_paths(settings: RuntimeSettings) -> StoragePaths:
    legacy = legacy_runtime_home()
    return StoragePaths(
        cairnly_home=str(cairnly_home()),
        runtime_home=str(runtime_install_root()),
        log_root=str(runtime_instance_logs_root().parent),
        data_dir=str(settings.resolved_data_dir),
        legacy_runtime_home=str(legacy) if legacy else None,
        worktrees_root=str(managed_worktrees_root(Path.home())),
    )


def current_runtime_version() -> str:
    return os.getenv("CAIRNLY_RUNTIME_VERSION") or get_runtime_version()


def git_facts(path: str) -> dict[str, str | None]:
    """A worktree's branch and repository, from its git files rather than by
    running git: ``<worktree>/.git`` names its git dir, whose ``HEAD`` holds
    the branch and ``commondir`` leads to the repository's ``.git``."""
    try:
        pointer = re.search(r"^gitdir:\s*(.+?)\s*$", Path(path, ".git").read_text(encoding="utf-8"), re.M)
    except OSError:
        return {"branch": None, "repositoryRoot": None}
    if not pointer:
        return {"branch": None, "repositoryRoot": None}
    git_dir = Path(path, pointer.group(1)).resolve()

    def read(name: str) -> str:
        try:
            return (git_dir / name).read_text(encoding="utf-8")
        except OSError:
            return ""

    head = re.search(r"^ref:\s*refs/heads/(.+?)\s*$", read("HEAD"), re.M)
    common = read("commondir").strip()
    common_dir = (git_dir / common).resolve() if common else None
    repository = common_dir.parent if common_dir and common_dir.name == ".git" else common_dir
    return {"branch": head.group(1) if head else None, "repositoryRoot": str(repository) if repository else None}


def _folders(path: str) -> list[str]:
    try:
        return sorted(entry.name for entry in os.scandir(path) if entry.is_dir(follow_symlinks=False))
    except OSError:
        return []


def measure_chats(workspaces_root: str) -> list[dict[str, Any]]:
    """Each chat folder under ``<data>/workspaces/<id>/chats``, measured whole."""
    chats = []
    for workspace_id in _folders(workspaces_root):
        chats_root = os.path.join(workspaces_root, workspace_id, "chats")
        for chat_id in _folders(chats_root):
            path = os.path.join(chats_root, chat_id)
            try:
                size, _files, modified = measure(path)
            except OSError:
                # Deleted since it was listed (a cleanup running alongside).
                continue
            chats.append(
                {"workspaceId": workspace_id, "chatId": chat_id, "path": path, "bytes": size, "modifiedAt": modified}
            )
    return chats


def measure_worktrees(root: str) -> list[dict[str, Any]]:
    """Each worktree under ``<root>/<repo>-<hash>/<name>``, measured whole, largest first."""
    worktrees = []
    for family in _folders(root):
        for name in _folders(os.path.join(root, family)):
            path = os.path.join(root, family, name)
            try:
                size, files, modified = measure(path)
            except OSError:
                continue
            worktrees.append(
                {"path": path, "name": name, **git_facts(path), "bytes": size, "fileCount": files, "modifiedAt": modified}
            )
    return sorted(worktrees, key=lambda item: -item["bytes"])


class StorageService:
    def __init__(
        self,
        *,
        paths: Callable[[], StoragePaths],
        chat_facts: ChatFacts,
        current_version: Callable[[], str | None] = current_runtime_version,
        own_logs_dir: Callable[[], str | None] = lambda: None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._paths = paths
        self._chat_facts = chat_facts
        self._current_version = current_version
        self._own_logs_dir = own_logs_dir
        self._clock = clock
        self._report: dict[str, Any] | None = None
        self._report_task: asyncio.Task[dict[str, Any]] | None = None
        self._worktrees: dict[str, Any] | None = None
        self._worktrees_task: asyncio.Task[dict[str, Any]] | None = None
        #: Bumped by every removal: a scan begun before it is not reused.
        self._generation = 0
        self.jobs = RemovalJobs()
        #: A removal being planned, not yet among ``jobs``.
        self._starting = False
        self._log = feature_log("storage")

    @classmethod
    def for_settings(cls, settings: RuntimeSettings, chat_facts: ChatFacts) -> StorageService:
        return cls(
            paths=lambda: storage_paths(settings),
            chat_facts=chat_facts,
            own_logs_dir=lambda: str(runtime_logs_dir(settings.scope_user_id)),
        )

    async def report(self, *, refresh: bool = False) -> dict[str, Any]:
        cached = self._report
        if not refresh and cached and self._clock() - cached["scannedAt"] / 1000 < REPORT_REUSE_SECONDS:
            return cached
        # Opening the page twice, or Rescan during a scan, shares the scan.
        if self._report_task is None or self._report_task.done():
            generation = self._generation
            task = asyncio.create_task(self._build_report())

            def keep(done: asyncio.Task[dict[str, Any]]) -> None:
                if not done.cancelled() and done.exception() is None and generation == self._generation:
                    self._report = done.result()

            task.add_done_callback(keep)
            self._report_task = task
        return await asyncio.shield(self._report_task)

    async def worktrees(self, *, refresh: bool = False) -> dict[str, Any]:
        cached = self._worktrees
        if not refresh and cached and self._clock() - cached["scannedAt"] / 1000 < REPORT_REUSE_SECONDS:
            return cached
        if self._worktrees_task is None or self._worktrees_task.done():
            root = self._paths().worktrees_root
            task = asyncio.create_task(self._build_worktrees(root))
            task.add_done_callback(
                lambda done: setattr(self, "_worktrees", done.result())
                if not done.cancelled() and done.exception() is None
                else None
            )
            self._worktrees_task = task
        return await asyncio.shield(self._worktrees_task)

    async def _build_worktrees(self, root: str | None) -> dict[str, Any]:
        worktrees = await to_thread.run_sync(measure_worktrees, root) if root else []
        return {"root": root or "", "worktrees": worktrees, "scannedAt": self._clock() * 1000}

    async def scan_path(self, path: str) -> dict[str, Any]:
        """One folder inside the Cairnly folders, for looking deeper than the report keeps."""
        paths = self._paths()
        roots = [paths.cairnly_home, *self._other_roots(paths)]
        if not os.path.isabs(path) or not any(is_within(root, path) for root in roots):
            raise ValueError("Only folders inside Cairnly's data folders can be scanned")
        return (await to_thread.run_sync(scan_tree, path)).tree

    async def start_removal(self, requested: list[str]) -> dict[str, Any]:
        """Check each path again now and start deleting what may go."""
        # Claimed before the first await, so a second request cannot start
        # another while this one is still planning.
        if self._starting or self.jobs.running():
            raise RemovalRunningError("A removal is already running")
        self._starting = True
        try:
            paths = self._paths()
            context = RemovalContext(
                paths=paths,
                current_version=self._current_version(),
                own_logs_dir=self._own_logs_dir(),
                instances=await to_thread.run_sync(self._instances, paths),
                now=self._clock(),
            )
            planned, kept = await to_thread.run_sync(plan_removal, requested, context)
            sizes = {item.path: self._size(item.path) for item in planned}
            job = RemovalJob(planned=planned, kept=kept, sizes={k: v for k, v in sizes.items() if v is not None})
            self.jobs.add(job)
        finally:
            self._starting = False
        self._log.info("removal started", paths=len(requested), planned=len(planned), kept=len(kept))
        asyncio.create_task(self._run(job))
        return job.snapshot()

    def removal(self, job_id: str) -> dict[str, Any] | None:
        job = self.jobs.get(job_id)
        return job.snapshot() if job else None

    async def _run(self, job: RemovalJob) -> None:
        started = self._clock()
        try:
            await to_thread.run_sync(job.run)
        finally:
            # The next report scans again rather than show what is gone.
            self._generation += 1
            self._report = None
            failed = [item for item in job.kept if item["reason"] == "failed"]
            kept: dict[str, int] = {}
            for item in job.kept:
                kept[item["reason"]] = kept.get(item["reason"], 0) + 1
            self._log.info(
                "removal finished",
                removed=len(job.removed),
                freed_bytes=job.freed_bytes,
                kept=kept,
                failed=[{"path": item["path"], "detail": item.get("detail")} for item in failed[:5]],
                seconds=round(self._clock() - started),
            )

    def _size(self, path: str) -> int | None:
        report = self._report
        if not report:
            return None
        for tree in (report["tree"], *report["otherLocations"]):
            node = find_node(tree, path)
            if node:
                return node["bytes"]
        return None

    def _instances(self, paths: StoragePaths) -> list[KnownInstance]:
        legacy = Path(paths.legacy_runtime_home) if paths.legacy_runtime_home else None
        return known_instances(Path(paths.runtime_home), Path(paths.log_root), legacy)

    def _other_roots(self, paths: StoragePaths) -> list[str]:
        """Cairnly folders an override or the old layout put outside the data folder,
        and what is left of the old layout's folder if removing it stopped part-way."""
        legacy = paths.legacy_runtime_home
        leftovers = []
        if legacy:
            parent = os.path.dirname(legacy)
            try:
                leftovers = [
                    os.path.join(parent, name)
                    for name in sorted(os.listdir(parent))
                    if is_legacy_home_leftover(os.path.join(parent, name), legacy)
                ]
            except OSError:
                leftovers = []
        roots: list[str] = []
        for candidate in (paths.runtime_home, paths.log_root, paths.data_dir, legacy, *leftovers):
            if not candidate or is_within(paths.cairnly_home, candidate):
                continue
            if any(is_within(root, candidate) for root in roots) or not os.path.exists(candidate):
                continue
            roots.append(candidate)
        return roots

    async def _build_report(self) -> dict[str, Any]:
        started = self._clock()
        paths = self._paths()
        other_roots = self._other_roots(paths)
        workspaces_root = os.path.join(paths.data_dir, "workspaces")

        def scan_all() -> tuple[Any, list[dict[str, Any]], list[KnownInstance], list[dict[str, Any]]]:
            main = scan_tree(paths.cairnly_home)
            others = []
            for root in other_roots:
                try:
                    tree = scan_tree(root, OTHER_LOCATION_LIMITS).tree
                except OSError:
                    continue
                if tree["bytes"] > 0:
                    others.append(tree)
            return main, others, self._instances(paths), measure_chats(workspaces_root)

        (main, others, instances, chat_folders), (chat_rows, workspace_rows) = await asyncio.gather(
            to_thread.run_sync(scan_all), self._chat_facts()
        )
        version = self._current_version()
        annotations: dict[str, Any] = {}
        for tree in (main.tree, *others):
            annotations.update(
                annotate(
                    tree,
                    runtime_home=paths.runtime_home,
                    log_root=paths.log_root,
                    current_version=version,
                    own_logs_dir=self._own_logs_dir(),
                    instances=instances,
                )
            )
        for tree in others:
            if same_path(tree["path"], paths.legacy_runtime_home or "") or is_legacy_home_leftover(
                tree["path"], paths.legacy_runtime_home
            ):
                annotations[tree["path"]] = {"usage": "unused", "reason": "legacy-home"}

        rows = {(row["workspaceId"], row["chatId"]): row for row in chat_rows}
        chats = []
        for folder in chat_folders:
            row = rows.get((folder["workspaceId"], folder["chatId"]))
            chats.append(
                {
                    **folder,
                    "title": row["title"] if row else None,
                    "status": row["status"] if row else None,
                    "updatedAt": row["updatedAt"] if row else None,
                }
            )
        try:
            usage = shutil.disk_usage(paths.cairnly_home)
            disk = {"totalBytes": usage.total, "freeBytes": usage.free}
        except OSError:
            disk = None
        return {
            "root": paths.cairnly_home,
            "platform": sys.platform,
            "scannedAt": self._clock() * 1000,
            "durationMs": (self._clock() - started) * 1000,
            "totalBytes": main.total_bytes,
            "fileCount": main.file_count,
            "disk": disk,
            "categories": categorize(main.tree, paths.runtime_home),
            "tree": main.tree,
            "otherLocations": others,
            "annotations": annotations,
            "currentRuntimeVersion": version,
            "chats": chats,
            "workspaces": workspace_rows,
        }
