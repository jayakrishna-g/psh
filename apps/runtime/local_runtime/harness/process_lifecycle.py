"""Cross-platform process-tree spawn and shutdown policy.

All terminal subprocesses use one adapter. Shutdown is asynchronous so it never
blocks the event loop; ``force_stop`` is the one synchronous revocation and
does not wait.

POSIX: an isolated process group gets SIGTERM, then SIGKILL after a short grace
period.

Windows: a shell spawned with ``owned=True`` runs in its own Job Object
(``windows_job``), the counterpart of the POSIX process group. Stopping the
shell terminates the job, which reaches every process the command started even
after their parents exited. Console programs have no graceful stop a windowless
parent can rely on, so the job is terminated directly. Processes without a job
(other spawners, or a host that refuses jobs) fall back to the OS
``taskkill /T`` tree operation instead of killing only the intermediate
``cmd.exe``.

``own`` returns the token a caller passes back to every stop. ``release``
drops it when the command finishes; whatever the command left running keeps
running, on every platform.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import subprocess
import sys
from typing import Any

from local_runtime.harness.windows_job import (
    CREATE_SUSPENDED,
    JobApi,
    WindowsJob,
    default_job_api,
    own_suspended_process,
)

_CREATE_NEW_PROCESS_GROUP = 0x00000200
# A forced ``taskkill /T`` walks the whole tree. Off the event loop it may take
# as long as it needs; cutting it off at the grace period can leave the tree up.
_FORCED_TASKKILL_TIMEOUT_S = 5.0


class PosixProcessTree:
    def force_stop(self, pid: int, *, owner: Any = None) -> None:
        """Revoke a tree immediately without a blocking grace-period sleep."""
        self._signal(pid, signal.SIGKILL)

    def spawn_kwargs(self, *, owned: bool = False) -> dict[str, Any]:
        return {"start_new_session": True}

    def own(self, proc: asyncio.subprocess.Process) -> None:
        """The process group (its PID) already identifies the tree."""
        return None

    def release(self, owner: Any) -> None:
        return None

    @staticmethod
    def _signal(pid: int, sig: signal.Signals) -> None:
        with contextlib.suppress(ProcessLookupError, PermissionError, OSError):
            os.killpg(pid, sig)

    async def stop_async(
        self,
        proc: asyncio.subprocess.Process,
        *,
        grace_seconds: float,
        owner: Any = None,
    ) -> None:
        self._signal(proc.pid, signal.SIGTERM)
        await asyncio.sleep(max(0.0, grace_seconds))
        self._signal(proc.pid, signal.SIGKILL)


class WindowsProcessTree:
    def __init__(
        self,
        *,
        taskkill_executable: str = "taskkill.exe",
        jobs: JobApi | None | bool = True,
    ) -> None:
        self._taskkill_executable = taskkill_executable
        # ``True`` selects the native binding where available.
        self._jobs: JobApi | None = default_job_api() if jobs is True else (jobs or None)

    def force_stop(self, pid: int, *, owner: WindowsJob | None = None) -> None:
        if owner is not None and owner.terminate():
            return
        self._taskkill(pid, force=True, timeout=0.15)

    def spawn_kwargs(self, *, owned: bool = False) -> dict[str, Any]:
        """``owned`` callers must pass the new process to ``own`` at once."""
        flags = _CREATE_NEW_PROCESS_GROUP
        if owned and self._jobs is not None:
            flags |= CREATE_SUSPENDED
        return {"creationflags": flags}

    def own(self, proc: asyncio.subprocess.Process) -> WindowsJob | None:
        """Start a process spawned with ``owned=True`` inside its own job."""
        if self._jobs is None:
            return None
        return own_suspended_process(self._jobs, proc.pid)

    def release(self, owner: WindowsJob | None) -> None:
        """Forget a finished shell's job; anything it left behind keeps running."""
        if owner is not None:
            owner.close()

    def _taskkill(self, pid: int, *, force: bool, timeout: float) -> None:
        command = [self._taskkill_executable, "/PID", str(pid), "/T"]
        if force:
            command.append("/F")
        with contextlib.suppress(Exception):
            subprocess.run(
                command,
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=max(0.1, timeout),
            )

    async def stop_async(
        self,
        proc: asyncio.subprocess.Process,
        *,
        grace_seconds: float,
        owner: WindowsJob | None = None,
    ) -> None:
        if owner is not None and owner.terminate():
            return
        await asyncio.to_thread(
            self._taskkill,
            proc.pid,
            force=False,
            timeout=grace_seconds,
        )
        await asyncio.sleep(max(0.0, grace_seconds))
        await asyncio.to_thread(
            self._taskkill,
            proc.pid,
            force=True,
            timeout=_FORCED_TASKKILL_TIMEOUT_S,
        )


def process_tree_for_platform(platform: str) -> PosixProcessTree | WindowsProcessTree:
    return WindowsProcessTree() if platform == "win32" else PosixProcessTree()


PROCESS_TREE = process_tree_for_platform(sys.platform)
