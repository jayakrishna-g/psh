"""Bounded, chronological capture for long-running background shells."""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from local_runtime.harness import backend as backend_mod
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.managed_shell import ManagedShell
from local_runtime.harness.shell_results import BackgroundHandle
from tests._deadlines import until_sync


def test_snapshot_can_overlap_background_start(tmp_path, monkeypatch) -> None:
    backend = _backend(tmp_path)
    backend.execute_background(_py("import time; time.sleep(2)"))
    entered, release = threading.Event(), threading.Event()
    original = ManagedShell.exit_code

    def pause_poll(shell):
        if threading.current_thread().name.startswith("snapshot-probe") and not entered.is_set():
            entered.set()
            assert release.wait(3)
        return original.fget(shell)

    # Pause the snapshot while it reads a shell's status.
    monkeypatch.setattr(ManagedShell, "exit_code", property(pause_poll))
    try:
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="snapshot-probe") as pool:
            pending = pool.submit(backend.background_task_snapshots)
            try:
                assert entered.wait(3)
                backend.execute_background(_py("print('new-shell')"))
            finally:
                release.set()
            assert pending.result(timeout=3)
        assert len(backend.list_background()) == 2
    finally:
        release.set()
        backend.kill_all_background()


def test_parallel_reads_do_not_duplicate_a_page(tmp_path, monkeypatch) -> None:
    backend = _backend(tmp_path)
    handle = backend.execute_background(_py("import sys; sys.stdout.write('abcdef')"))
    _wait_for_exit(backend, handle.shell_id)
    shell = backend._bg[handle.shell_id]
    original = shell.output.read_from
    barrier = threading.Barrier(2)

    def overlap(offset, *, max_bytes):
        try:
            barrier.wait(timeout=0.1)
        except threading.BrokenBarrierError:
            pass
        return original(offset, max_bytes=max_bytes)

    monkeypatch.setattr(shell.output, "read_from", overlap)
    monkeypatch.setattr(backend_mod, "_BACKGROUND_READ_MAX_BYTES", 3)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            pages = list(pool.map(backend.read_background, [handle.shell_id] * 2))
        assert sorted(page.stdout.split("\n[... more output")[0] for page in pages) == [
            "abc",
            "def",
        ]
    finally:
        backend.kill_all_background()


def _py(code: str) -> str:
    """A one-line Python command; the same on POSIX shells and cmd.exe."""
    return f'"{sys.executable}" -c "{code}"'


def _gated_shells(backend: SandboxedLocalBackend, tmp_path: Path, count: int) -> list[BackgroundHandle]:
    """Start ``count`` shells that all stay alive until released.

    Finished shells are retired to history in the order they finish, so a test
    of which ones are kept must decide that order: each is released in turn,
    and the next only once the previous one has exited.
    """
    gates = [tmp_path / f"release-{index}" for index in range(count)]
    handles = [
        backend.execute_background(
            _py(
                "import os, time; "
                f"[time.sleep(0.01) for _ in iter(lambda: os.path.exists('{gate.as_posix()}'), True)]"
            )
        )
        for gate in gates
    ]
    for gate, handle in zip(gates, handles, strict=True):
        gate.touch()
        until_sync(
            lambda shell_id=handle.shell_id: not any(
                info.running for info in backend.list_background() if info.shell_id == shell_id
            )
        )
    return handles


def _backend(tmp_path: Path, *, persist_logs: bool = False) -> SandboxedLocalBackend:
    output_dir = tmp_path / "scratchpad-work"
    if persist_logs:
        output_dir.mkdir()
    return SandboxedLocalBackend(
        root_dir=str(tmp_path),
        allowed_directories=[str(tmp_path)],
        execute_output_dir=(output_dir if persist_logs else None),
    )


def _wait_for_exit(backend: SandboxedLocalBackend, shell_id: str, timeout: float = 3) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not next(p for p in backend.list_background() if p.shell_id == shell_id).running:
            return
        time.sleep(0.02)
    pytest.fail(f"background shell {shell_id} did not exit")


def test_console_encoded_background_pages_and_log_keep_original_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    monkeypatch.setattr(backend_mod, "_BACKGROUND_READ_MAX_BYTES", 2)
    backend = _backend(tmp_path, persist_logs=True)
    raw = "版权".encode("gbk")
    script = f"import os; os.write(1, bytes.fromhex('{raw.hex()}'))"
    handle = backend.execute_background(f'"{sys.executable}" -c "{script}"')
    try:
        _wait_for_exit(backend, handle.shell_id)
        first = backend.read_background(handle.shell_id)
        second = backend.read_background(handle.shell_id)
        assert first.stdout.startswith("版\n")
        assert second.stdout.startswith("权\n")
        saved_path = Path(second.stdout.rsplit("Full output saved to: ", 1)[1])
        assert saved_path.read_bytes() == raw
    finally:
        backend.kill_all_background()


def test_background_output_is_chronological_and_incremental(tmp_path: Path) -> None:
    backend = _backend(tmp_path, persist_logs=True)
    script = (
        "import os,time; "
        "os.write(1,b'OUT1\\n'); time.sleep(.03); "
        "os.write(2,b'ERR1\\n'); time.sleep(.03); "
        "os.write(1,b'OUT2\\n'); time.sleep(.03); "
        "os.write(2,b'ERR2\\n')"
    )
    handle = backend.execute_background(f'"{sys.executable}" -c "{script}"')
    try:
        _wait_for_exit(backend, handle.shell_id)
        output = backend.read_background(handle.shell_id)

        assert output.running is False
        assert output.stdout.startswith("OUT1\nERR1\nOUT2\nERR2\n")
        assert "Full output saved to:" in output.stdout
        assert output.stderr == ""
        saved_path = Path(output.stdout.rsplit("Full output saved to: ", 1)[1])
        assert saved_path.parent == tmp_path / "scratchpad-work"
        assert saved_path.read_bytes() == b"OUT1\nERR1\nOUT2\nERR2\n"
        assert backend.read_background(handle.shell_id).stdout == (
            f"Full output saved to: {saved_path}"
        )
    finally:
        backend.kill_all_background()


def test_background_capture_is_bounded_and_signals_dropped_output(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(backend_mod, "_BACKGROUND_OUTPUT_BUFFER_BYTES", 128)
    monkeypatch.setattr(backend_mod, "_BACKGROUND_READ_MAX_BYTES", 128)
    backend = _backend(tmp_path, persist_logs=True)
    script = "import os; os.write(1, b'HEAD:' + b'x' * 300 + b':TAIL')"
    expected = b"HEAD:" + b"x" * 300 + b":TAIL"
    handle = backend.execute_background(f'"{sys.executable}" -c "{script}"')
    try:
        _wait_for_exit(backend, handle.shell_id)
        snapshot = backend.background_task_snapshots(tail_bytes=40)[0]
        output = backend.read_background(handle.shell_id)

        assert snapshot["output"].endswith(":TAIL")
        assert snapshot["output_revision"] == 310
        assert "bytes dropped" in output.stdout
        assert ":TAIL" in output.stdout
        assert "Full output saved to:" in output.stdout
        saved_path = Path(output.stdout.rsplit("Full output saved to: ", 1)[1])
        assert saved_path.read_bytes() == expected
        assert len(backend._bg[handle.shell_id].output) <= 128
    finally:
        backend.kill_all_background()


def test_background_registry_caps_finished_shell_retention(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(backend_mod, "_BACKGROUND_FINISHED_RETENTION", 2)
    backend = _backend(tmp_path, persist_logs=True)
    try:
        handles = _gated_shells(backend, tmp_path, 4)

        infos = backend.list_background()

        assert [info.shell_id for info in infos] == [handle.shell_id for handle in handles]
        assert len(backend._bg) == 2
        assert {task["shell_id"]: task["pid"] for task in backend.background_task_snapshots()} == {
            handle.shell_id: handle.pid for handle in handles
        }
        old = backend.read_background(handles[0].shell_id)
        assert old.running is False
        assert old.exit_code == 0
        assert "Full output saved to:" in old.stdout
        assert Path(old.stdout.split("Full output saved to: ")[1]).is_file()
    finally:
        backend.kill_all_background()


def test_finished_shell_history_is_bounded_too(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(backend_mod, "_BACKGROUND_FINISHED_RETENTION", 1)
    monkeypatch.setattr(backend_mod, "_BACKGROUND_HISTORY_RETENTION", 2)
    backend = _backend(tmp_path, persist_logs=True)
    try:
        handles = _gated_shells(backend, tmp_path, 5)

        # One live record and the two newest summaries; the oldest are gone.
        assert [info.shell_id for info in backend.list_background()] == [
            handle.shell_id for handle in handles[2:]
        ]
        assert len(backend.background_task_snapshots()) == 3
        forgotten = backend.read_background(handles[0].shell_id)
        assert "No such background shell" in forgotten.stderr
    finally:
        backend.kill_all_background()


def test_start_overlapping_teardown_does_not_register_an_orphan(tmp_path, monkeypatch) -> None:
    backend = _backend(tmp_path)
    entered, release = threading.Event(), threading.Event()
    original = backend_mod.spawn_shell

    async def delayed_spawn(*args, **kwargs):
        # Hold the spawn on its owner loop while the revocation runs.
        entered.set()
        assert release.wait(3)
        return await original(*args, **kwargs)

    monkeypatch.setattr(backend_mod, "spawn_shell", delayed_spawn)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(backend.execute_background, _py("import time; time.sleep(3)"))
        try:
            assert entered.wait(3)
            backend.kill_all_background()
        finally:
            release.set()
        with pytest.raises(RuntimeError, match="cancelled during startup"):
            pending.result(timeout=3)
    assert backend.list_background() == []


@pytest.mark.skipif(os.name == "nt", reason="POSIX process-group regression")
def test_kill_background_stops_the_descendant_process_group(tmp_path: Path) -> None:
    backend = _backend(tmp_path)
    marker = tmp_path / f"background_tree_{os.getpid()}"
    marker.touch()
    handle = backend.execute_background(f"tail -f {marker.name} & wait")
    try:
        time.sleep(0.2)
        assert backend.kill_background(handle.shell_id) is True
        time.sleep(0.1)

        check = subprocess.run(
            ["pgrep", "-f", f"tail -f {marker.name}"],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        assert check.returncode != 0
    finally:
        backend.kill_all_background()


def test_shell_session_changes_only_when_the_backend_is_replaced(tmp_path: Path) -> None:
    """A later turn compares it with the one saved for the previous turn to
    tell the model that shells started earlier are gone. Stopping them all does
    not count: they stay listed as stopped, with their output and the reason."""
    backend = _backend(tmp_path)
    first = backend.shell_session_id

    backend.kill_all_background(reason="The attached folder was removed.")

    assert backend.shell_session_id == first
    assert _backend(tmp_path).shell_session_id != first
