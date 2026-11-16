"""Platform process-tree lifecycle adapters."""

from __future__ import annotations

import signal
import subprocess
import sys

import pytest
from local_runtime.harness.process_lifecycle import (
    PosixProcessTree,
    WindowsProcessTree,
    process_tree_for_platform,
)


class _StubbornProcess:
    pid = 4321


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX signals are unavailable on Windows")
@pytest.mark.asyncio
async def test_posix_adapter_uses_a_new_session_and_escalates_the_group(monkeypatch) -> None:
    signals: list[tuple[int, signal.Signals]] = []
    monkeypatch.setattr("os.killpg", lambda pid, sig: signals.append((pid, sig)))
    adapter = PosixProcessTree()

    await adapter.stop_async(_StubbornProcess(), grace_seconds=0.01)

    assert adapter.spawn_kwargs() == {"start_new_session": True}
    assert signals == [(4321, signal.SIGTERM), (4321, signal.SIGKILL)]


@pytest.mark.asyncio
async def test_windows_adapter_uses_tree_aware_taskkill_and_force_escalation(monkeypatch) -> None:
    commands: list[list[str]] = []
    timeouts: list[object] = []

    def fake_run(command: list[str], **kwargs: object) -> None:
        commands.append(command)
        timeouts.append(kwargs["timeout"])

    monkeypatch.setattr(subprocess, "run", fake_run)
    adapter = WindowsProcessTree(taskkill_executable="taskkill.exe")

    await adapter.stop_async(_StubbornProcess(), grace_seconds=0.01)

    assert adapter.spawn_kwargs()["creationflags"] == 0x00000200
    assert commands == [
        ["taskkill.exe", "/PID", "4321", "/T"],
        ["taskkill.exe", "/PID", "4321", "/T", "/F"],
    ]
    # The forced tree kill is not cut off at the short grace period.
    assert timeouts[1] >= 1


@pytest.mark.asyncio
async def test_windows_async_shutdown_uses_the_same_tree_policy(monkeypatch) -> None:
    commands: list[list[str]] = []
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda command, **_kwargs: commands.append(command),
    )
    adapter = WindowsProcessTree(taskkill_executable="taskkill.exe")
    proc = type("AsyncProc", (), {"pid": 9876})()

    await adapter.stop_async(proc, grace_seconds=0.01)

    assert commands == [
        ["taskkill.exe", "/PID", "9876", "/T"],
        ["taskkill.exe", "/PID", "9876", "/T", "/F"],
    ]


def test_platform_factory_selects_explicit_adapters() -> None:
    assert isinstance(process_tree_for_platform("linux"), PosixProcessTree)
    assert isinstance(process_tree_for_platform("darwin"), PosixProcessTree)
    assert isinstance(process_tree_for_platform("win32"), WindowsProcessTree)
