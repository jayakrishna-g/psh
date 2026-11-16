"""Windows job ownership policy, exercised on any platform with a fake binding."""

from __future__ import annotations

import subprocess
from types import SimpleNamespace

import pytest
from local_runtime.harness.process_lifecycle import WindowsProcessTree
from local_runtime.harness.windows_job import (
    CREATE_SUSPENDED,
    TERMINATED_EXIT_CODE,
    WindowsJob,
    own_suspended_process,
)

_NEW_PROCESS_GROUP = 0x00000200


class FakeJobs:
    """Records Win32 calls; each step can be made to fail."""

    def __init__(self, *, open_ok=True, job_ok=True, assign_ok=True, resume_ok=True,
                 terminate_ok=True):
        self.calls: list[tuple] = []
        self.open_ok, self.job_ok, self.assign_ok = open_ok, job_ok, assign_ok
        self.resume_ok, self.terminate_ok = resume_ok, terminate_ok
        self.open_handles: set[str] = set()

    def open_process(self, pid):
        self.calls.append(("open", pid))
        if not self.open_ok:
            return None
        self.open_handles.add(f"proc-{pid}")
        return f"proc-{pid}"

    def resume(self, process):
        self.calls.append(("resume", process))
        return self.resume_ok

    def close_handle(self, handle):
        self.calls.append(("close", handle))
        self.open_handles.discard(handle)

    def create_job(self):
        self.calls.append(("create",))
        if not self.job_ok:
            return None
        self.open_handles.add("job")
        return "job"

    def assign(self, job, process):
        self.calls.append(("assign", job, process))
        return self.assign_ok

    def terminate(self, job, exit_code):
        self.calls.append(("terminate", job, exit_code))
        return self.terminate_ok



def names(api: FakeJobs) -> list[str]:
    return [call[0] for call in api.calls]


# ── Owning a new process ─────────────────────────────────────────────────


def test_a_new_process_joins_its_job_before_it_runs():
    api = FakeJobs()
    job = own_suspended_process(api, 42)
    assert isinstance(job, WindowsJob)
    # Assignment strictly precedes resume: nothing can start outside the job.
    assert names(api) == ["open", "create", "assign", "resume", "close"]
    assert api.open_handles == {"job"}, "only the job handle stays open"


@pytest.mark.parametrize("failure", ["job_ok", "assign_ok"])
def test_without_a_usable_job_the_process_still_runs_untracked(failure):
    api = FakeJobs(**{failure: False})
    assert own_suspended_process(api, 42) is None
    assert ("resume", "proc-42") in api.calls, "a process is never left suspended"
    assert api.open_handles == set(), "a job that could not be used is closed"


def test_a_process_that_cannot_resume_is_reported_and_its_job_ended():
    api = FakeJobs(resume_ok=False)
    with pytest.raises(OSError, match="Could not start"):
        own_suspended_process(api, 42)
    assert ("terminate", "job", TERMINATED_EXIT_CODE) in api.calls
    assert api.open_handles == set()


def test_a_process_that_cannot_be_opened_is_reported():
    api = FakeJobs(open_ok=False)
    with pytest.raises(OSError, match="Could not open"):
        own_suspended_process(api, 42)
    assert names(api) == ["open"]


# ── Spawn options ────────────────────────────────────────────────────────


def test_only_owned_spawns_start_suspended():
    tree = WindowsProcessTree(jobs=FakeJobs())
    # Other spawners (the file watcher) must never get a suspended process.
    assert tree.spawn_kwargs() == {"creationflags": _NEW_PROCESS_GROUP}
    assert tree.spawn_kwargs(owned=True) == {"creationflags": _NEW_PROCESS_GROUP | CREATE_SUSPENDED}


def test_without_job_support_owned_spawns_are_not_suspended():
    tree = WindowsProcessTree(jobs=None)
    assert tree.spawn_kwargs(owned=True) == {"creationflags": _NEW_PROCESS_GROUP}
    assert tree.own(SimpleNamespace(pid=7)) is None


# ── Stopping ─────────────────────────────────────────────────────────────


@pytest.fixture
def taskkills(monkeypatch):
    commands: list[list[str]] = []
    monkeypatch.setattr(subprocess, "run", lambda command, **_kwargs: commands.append(command))
    return commands


@pytest.mark.asyncio
async def test_stopping_an_owned_tree_terminates_its_job_without_taskkill(taskkills):
    api = FakeJobs()
    tree = WindowsProcessTree(jobs=api)
    job = tree.own(SimpleNamespace(pid=42))
    await tree.stop_async(SimpleNamespace(pid=42), grace_seconds=5, owner=job)
    tree.force_stop(42, owner=job)
    assert names(api).count("terminate") == 2
    assert taskkills == []


@pytest.mark.asyncio
async def test_a_failed_job_termination_falls_back_to_taskkill(taskkills):
    api = FakeJobs(terminate_ok=False)
    tree = WindowsProcessTree(taskkill_executable="taskkill.exe", jobs=api)
    job = tree.own(SimpleNamespace(pid=42))
    await tree.stop_async(SimpleNamespace(pid=42), grace_seconds=0.01, owner=job)
    tree.force_stop(42, owner=job)
    assert taskkills == [
        ["taskkill.exe", "/PID", "42", "/T"],
        ["taskkill.exe", "/PID", "42", "/T", "/F"],
        ["taskkill.exe", "/PID", "42", "/T", "/F"],
    ]


@pytest.mark.asyncio
async def test_untracked_processes_keep_the_taskkill_tree_stop(taskkills):
    tree = WindowsProcessTree(taskkill_executable="taskkill.exe", jobs=FakeJobs())
    await tree.stop_async(SimpleNamespace(pid=9), grace_seconds=0.01)
    tree.force_stop(9)
    assert [command[-1] for command in taskkills] == ["/T", "/F", "/F"]


# ── Releasing ────────────────────────────────────────────────────────────


def test_a_finished_tree_releases_its_job_and_leaves_what_it_started_running():
    """As with a POSIX process group, finishing never kills anything."""
    api = FakeJobs()
    tree = WindowsProcessTree(jobs=api)
    job = tree.own(SimpleNamespace(pid=42))
    tree.release(job)
    tree.release(job)
    tree.release(None)
    assert "terminate" not in names(api)
    assert names(api).count("close") == 2, "the process handle, then the job once"
    assert job.closed and api.open_handles == set()
    assert job.terminate() is False, "a released job can no longer stop anything"


# ── The ctypes binding, checked without Windows ──────────────────────────

import ctypes  # noqa: E402

from local_runtime.harness.windows_job import (  # noqa: E402
    JobBasicLimit,
    JobExtendedLimit,
    JobIoCounters,
    Win32JobApi,
)


@pytest.mark.skipif(ctypes.sizeof(ctypes.c_size_t) != 8, reason="Win64 layout is checked on 64-bit hosts")
def test_job_structures_match_the_win64_layout():
    # Sizes and offsets from the Windows SDK headers for 64-bit processes.
    assert ctypes.sizeof(JobBasicLimit) == 64
    assert ctypes.sizeof(JobIoCounters) == 48
    assert ctypes.sizeof(JobExtendedLimit) == 144
    assert JobBasicLimit.LimitFlags.offset == 16
    assert JobBasicLimit.ActiveProcessLimit.offset == 40
    assert JobBasicLimit.Affinity.offset == 48
    assert JobExtendedLimit.IoInfo.offset == 64
    assert JobExtendedLimit.ProcessMemoryLimit.offset == 112


class _Fn:
    """A stand-in for a ctypes foreign function that records its calls."""

    def __init__(self, result=1, effect=None):
        self.calls: list[tuple] = []
        self.result = result
        self.effect = effect
        self.argtypes = None
        self.restype = None

    def __call__(self, *args):
        self.calls.append(args)
        if self.effect is not None:
            self.effect(*args)
        return self.result


def _dlls(**overrides):
    kernel32 = SimpleNamespace(
        OpenProcess=_Fn(result=101), CloseHandle=_Fn(), CreateJobObjectW=_Fn(result=202),
        SetInformationJobObject=_Fn(), AssignProcessToJobObject=_Fn(), TerminateJobObject=_Fn(),
    )
    ntdll = SimpleNamespace(NtResumeProcess=_Fn(result=0))
    for name, fn in overrides.items():
        setattr(ntdll if name == "NtResumeProcess" else kernel32, name, fn)
    return kernel32, ntdll


def test_every_foreign_function_gets_explicit_types():
    kernel32, ntdll = _dlls()
    Win32JobApi(kernel32=kernel32, ntdll=ntdll)
    for fn in (*vars(kernel32).values(), *vars(ntdll).values()):
        assert fn.argtypes is not None and fn.restype is not None
    # Handles are pointer-sized; a 32-bit int would truncate them on Win64.
    assert kernel32.OpenProcess.restype is ctypes.c_void_p
    assert kernel32.CreateJobObjectW.restype is ctypes.c_void_p


def test_a_new_job_never_kills_on_close_and_allows_explicit_breakaway():
    seen = {}

    def capture(job, info_class, info_pointer, size):
        seen.update(job=job, info_class=info_class, size=size,
                    flags=info_pointer._obj.BasicLimitInformation.LimitFlags)

    kernel32, ntdll = _dlls(SetInformationJobObject=_Fn(effect=capture))
    api = Win32JobApi(kernel32=kernel32, ntdll=ntdll)
    assert api.create_job() == 202
    assert kernel32.CreateJobObjectW.calls == [(None, None)]
    assert seen == {"job": 202, "info_class": 9, "size": ctypes.sizeof(JobExtendedLimit),
                    # BREAKAWAY_OK only: no KILL_ON_JOB_CLOSE (0x2000).
                    "flags": 0x0800}


def test_a_job_whose_limits_cannot_be_set_is_closed_and_not_used():
    kernel32, ntdll = _dlls(SetInformationJobObject=_Fn(result=0))
    api = Win32JobApi(kernel32=kernel32, ntdll=ntdll)
    assert api.create_job() is None
    assert kernel32.CloseHandle.calls == [(202,)]
    kernel32, ntdll = _dlls(CreateJobObjectW=_Fn(result=None))
    assert Win32JobApi(kernel32=kernel32, ntdll=ntdll).create_job() is None


def test_process_access_resume_and_terminate_calls():
    kernel32, ntdll = _dlls()
    api = Win32JobApi(kernel32=kernel32, ntdll=ntdll)
    assert api.open_process(4242) == 101
    # PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_SUSPEND_RESUME, not inheritable.
    assert kernel32.OpenProcess.calls == [(0x0001 | 0x0100 | 0x0800, False, 4242)]
    assert api.resume(101) is True
    assert api.assign(202, 101) is True
    assert kernel32.AssignProcessToJobObject.calls == [(202, 101)]
    assert api.terminate(202, TERMINATED_EXIT_CODE) is True
    assert kernel32.TerminateJobObject.calls == [(202, 1)]


def test_failed_calls_are_reported_as_failures():
    kernel32, ntdll = _dlls(
        TerminateJobObject=_Fn(result=0),
        AssignProcessToJobObject=_Fn(result=0), NtResumeProcess=_Fn(result=-1073741823),
    )
    api = Win32JobApi(kernel32=kernel32, ntdll=ntdll)
    assert api.terminate(202, 1) is False
    assert api.assign(202, 101) is False
    assert api.resume(101) is False, "any NTSTATUS other than STATUS_SUCCESS"


def test_the_whole_ownership_flow_through_the_binding():
    kernel32, ntdll = _dlls()
    api = Win32JobApi(kernel32=kernel32, ntdll=ntdll)
    job = own_suspended_process(api, 4242)
    assert job is not None
    assert ntdll.NtResumeProcess.calls == [(101,)]
    assert kernel32.CloseHandle.calls == [(101,)], "the process handle is released, the job kept"
    tree = WindowsProcessTree(jobs=api)
    tree.force_stop(4242, owner=job)
    assert kernel32.TerminateJobObject.calls == [(202, 1)]
    tree.release(job)
    assert kernel32.CloseHandle.calls[-1] == (202,)
    assert kernel32.TerminateJobObject.calls == [(202, 1)], "release terminates nothing"
