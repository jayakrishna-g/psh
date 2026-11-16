"""Windows Job Objects: a job owns each running shell's process tree.

``taskkill /T`` finds descendants through parent process IDs at the moment it
runs. It misses a grandchild whose intermediate ``cmd.exe`` already exited, it
addresses processes by a PID that may have been reused, and it starts another
process for every stop. A job owns every process started inside it, whatever
happens to their parents, so terminating the job stops the whole tree at once.

This matches POSIX, where a shell's process group is the unit a stop signals.
The job is used only to stop a shell; it never ends processes on its own. When
a command finishes, its job handle is closed and anything it left behind (an
editor, a browser, a detached server) keeps running, as it would on macOS or
Linux. Closing a job or exiting the Runtime kills nothing.

The shell is created suspended, placed in its job and only then resumed, so
nothing it starts can run outside the job. Children that explicitly ask to
break away are allowed to, as a POSIX process may leave its session.

``Win32JobApi`` is the thin ctypes binding; the policy above it only uses that
interface, so it can be exercised on any platform with a fake binding.
"""

from __future__ import annotations

import ctypes
import sys
import threading
from typing import Any, Protocol

CREATE_SUSPENDED = 0x00000004

_PROCESS_TERMINATE = 0x0001
_PROCESS_SET_QUOTA = 0x0100
_PROCESS_SUSPEND_RESUME = 0x0800
_JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
_JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800

#: Exit status of processes ended by a job termination, as ``taskkill /F``.
TERMINATED_EXIT_CODE = 1


class JobApi(Protocol):
    def open_process(self, pid: int) -> Any: ...
    def resume(self, process: Any) -> bool: ...
    def close_handle(self, handle: Any) -> None: ...
    def create_job(self) -> Any: ...
    def assign(self, job: Any, process: Any) -> bool: ...
    def terminate(self, job: Any, exit_code: int) -> bool: ...


class WindowsJob:
    """An open job handle; terminate and close are safe from any thread."""

    def __init__(self, api: JobApi, handle: Any) -> None:
        self._api = api
        self._handle = handle
        self._lock = threading.Lock()

    @property
    def closed(self) -> bool:
        return self._handle is None

    def terminate(self) -> bool:
        with self._lock:
            if self._handle is None:
                return False
            return self._api.terminate(self._handle, TERMINATED_EXIT_CODE)


    def close(self) -> None:
        """Release the job handle; processes still inside it keep running."""
        with self._lock:
            handle, self._handle = self._handle, None
        if handle is not None:
            self._api.close_handle(handle)


def own_suspended_process(api: JobApi, pid: int) -> WindowsJob | None:
    """Put a process created suspended into a new job, then let it run.

    Returns ``None`` when no job could be used, in which case the process
    still runs and its tree is stopped the older way. Raises ``OSError`` only
    if the process cannot be resumed: it would otherwise never run.
    """
    process = api.open_process(pid)
    if not process:
        raise OSError(f"Could not open the new process {pid} to start it")
    job: WindowsJob | None = None
    try:
        handle = api.create_job()
        if handle:
            job = WindowsJob(api, handle)
            if not api.assign(handle, process):
                job.close()
                job = None
    finally:
        resumed = api.resume(process)
        api.close_handle(process)
    if not resumed:
        if job is not None:
            job.terminate()
            job.close()
        raise OSError(f"Could not start the new process {pid}")
    return job


# Win32 structures with fixed-width fields: DWORD is 32-bit and LARGE_INTEGER
# 64-bit on Windows, which ``wintypes`` only reflects on Windows itself. Fixed
# widths keep the layout identical everywhere, so it can be checked on any host.
_DWORD = ctypes.c_uint32


class JobBasicLimit(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", _DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", _DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", _DWORD),
        ("SchedulingClass", _DWORD),
    ]


class JobIoCounters(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in (
        "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
        "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
    )]


class JobExtendedLimit(ctypes.Structure):
    """``JOBOBJECT_EXTENDED_LIMIT_INFORMATION``."""

    _fields_ = [
        ("BasicLimitInformation", JobBasicLimit),
        ("IoInfo", JobIoCounters),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]



class Win32JobApi:
    """ctypes binding for the few kernel32/ntdll calls a job needs.

    ``kernel32``/``ntdll`` default to the system libraries; tests pass stand-ins
    to check every call's arguments on any platform.
    """

    def __init__(self, *, kernel32: Any = None, ntdll: Any = None) -> None:
        if kernel32 is None:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        if ntdll is None:
            ntdll = ctypes.WinDLL("ntdll")
        handle, boolean = ctypes.c_void_p, ctypes.c_int
        kernel32.OpenProcess.argtypes = [_DWORD, boolean, _DWORD]
        kernel32.OpenProcess.restype = handle
        kernel32.CloseHandle.argtypes = [handle]
        kernel32.CloseHandle.restype = boolean
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
        kernel32.CreateJobObjectW.restype = handle
        kernel32.SetInformationJobObject.argtypes = [handle, ctypes.c_int, ctypes.c_void_p, _DWORD]
        kernel32.SetInformationJobObject.restype = boolean
        kernel32.AssignProcessToJobObject.argtypes = [handle, handle]
        kernel32.AssignProcessToJobObject.restype = boolean
        kernel32.TerminateJobObject.argtypes = [handle, ctypes.c_uint32]
        kernel32.TerminateJobObject.restype = boolean
        # NtResumeProcess resumes every thread of a process created suspended;
        # Popen closes the primary thread handle ResumeThread would need.
        ntdll.NtResumeProcess.argtypes = [handle]
        ntdll.NtResumeProcess.restype = ctypes.c_long
        self._kernel32 = kernel32
        self._ntdll = ntdll

    def open_process(self, pid: int) -> Any:
        access = _PROCESS_TERMINATE | _PROCESS_SET_QUOTA | _PROCESS_SUSPEND_RESUME
        return self._kernel32.OpenProcess(access, False, pid)

    def resume(self, process: Any) -> bool:
        return self._ntdll.NtResumeProcess(process) == 0

    def close_handle(self, handle: Any) -> None:
        self._kernel32.CloseHandle(handle)

    def create_job(self) -> Any:
        job = self._kernel32.CreateJobObjectW(None, None)
        if not job:
            return None
        info = JobExtendedLimit()
        # No kill-on-close: like a POSIX process group, the job is only the
        # unit a stop terminates.
        info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_BREAKAWAY_OK
        if not self._kernel32.SetInformationJobObject(
            job, _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ctypes.byref(info), ctypes.sizeof(info),
        ):
            self._kernel32.CloseHandle(job)
            return None
        return job

    def assign(self, job: Any, process: Any) -> bool:
        return bool(self._kernel32.AssignProcessToJobObject(job, process))

    def terminate(self, job: Any, exit_code: int) -> bool:
        return bool(self._kernel32.TerminateJobObject(job, exit_code))



def default_job_api() -> JobApi | None:
    """The native binding on Windows; ``None`` where jobs are unavailable."""
    if sys.platform != "win32":
        return None
    try:
        return Win32JobApi()
    except (OSError, AttributeError):  # pragma: no cover - a stripped-down host
        return None
