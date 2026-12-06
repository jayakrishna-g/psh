from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.runtime import process_identity as identity

from tests.runtime._deadlines import budget, cli_timeout


@pytest.mark.parametrize("platform", ["linux", "darwin", "win32"])
def test_legacy_publication_before_unrelated_process_birth_proves_staleness(monkeypatch, platform):
    monkeypatch.setattr(identity.sys, "platform", platform)
    process = SimpleNamespace(pid=42, create_time=lambda: 456.0, cmdline=lambda: ["/usr/bin/sleep", "60"])
    assert identity.recorded_process_matches(process, {"started_at": "1970-01-01T00:02:03+00:00"}) is False


@pytest.mark.parametrize("started_at", [None, "invalid", "1970-01-01T00:02:03", "2999-01-01T00:00:00+00:00"])
def test_invalid_legacy_publication_does_not_prove_staleness(started_at):
    process = SimpleNamespace(pid=42, create_time=lambda: 456.0, cmdline=lambda: ["/usr/bin/sleep", "60"])
    assert identity.recorded_process_matches(process, {"started_at": started_at}) is None


@pytest.mark.parametrize("modern_fields", [{"process_started_at": None}, {"process_started_at": "bad"}, {"process_start_marker": None}])
def test_present_but_invalid_modern_identity_does_not_fall_back_to_legacy_time(modern_fields):
    process = SimpleNamespace(pid=42, create_time=lambda: 456.0, cmdline=lambda: ["/usr/bin/sleep", "60"])
    assert identity.recorded_process_matches(process, {
        "started_at": "1970-01-01T00:02:03+00:00", **modern_fields,
    }) is None


@pytest.mark.parametrize("command", [
    ["/bin/python3", "-m", "local_runtime", "serve"],
    ["/bin/cairnly-local-runtime-beta", "serve"],
    [], None,
])
@pytest.mark.parametrize("platform", ["linux", "darwin", "win32"])
def test_legacy_publication_mismatch_does_not_discard_possible_runtime(monkeypatch, command, platform):
    monkeypatch.setattr(identity.sys, "platform", platform)

    def cmdline():
        if command is None:
            raise identity.psutil.AccessDenied(42)
        return command

    process = SimpleNamespace(pid=42, create_time=lambda: 456.0, cmdline=cmdline)
    assert identity.recorded_process_matches(process, {"started_at": "1970-01-01T00:02:03+00:00"}) is None


def test_linux_marker_uses_boot_id_and_start_ticks_despite_complex_process_name(monkeypatch):
    monkeypatch.setattr(identity.sys, "platform", "linux")
    contents = {
        "/proc/sys/kernel/random/boot_id": "boot-a\n",
        "/proc/42/stat": "42 (a process ) name) " + " ".join(["S", *["0"] * 18, "456", "99"]),
    }
    monkeypatch.setattr(Path, "read_text", lambda path: contents[path.as_posix()])
    assert identity.process_start_marker(42) == "boot-a:456"


@pytest.mark.parametrize(
    "current_marker,expected",
    [("boot-a:456", True), ("boot-b:456", False), ("boot-a:789", False), (None, None)],
)
def test_marker_identity_is_independent_of_wall_clock(monkeypatch, current_marker, expected):
    process = SimpleNamespace(pid=42, create_time=lambda: pytest.fail("used wall-clock identity"))
    monkeypatch.setattr(identity, "process_start_marker", lambda _pid: current_marker)
    assert (
        identity.recorded_process_matches(
            process,
            {
                "process_start_marker": "boot-a:456",
                "process_started_at": 123.0,
            },
        )
        is expected
    )


@pytest.mark.parametrize(
    "platform,expected", [("linux", None), ("darwin", None), ("win32", False)]
)
def test_legacy_wall_clock_mismatch_only_proves_staleness_on_windows(
    monkeypatch, platform, expected
):
    monkeypatch.setattr(identity.sys, "platform", platform)
    process = SimpleNamespace(pid=42, create_time=lambda: 456.0)
    assert identity.recorded_process_matches(process, {"process_started_at": 123.0}) is expected


def test_linux_clock_step_keeps_legacy_record_ambiguous_without_signalling(monkeypatch, tmp_path):
    import json

    import psutil
    from local_runtime.cli import daemon_ops, probes, processes, stopping

    monkeypatch.setattr(identity.sys, "platform", "linux")
    lock = tmp_path / "runtime.lock"
    record = {"pid": 42, "port": 5511, "process_started_at": 123.0}
    lock.write_text(json.dumps(record))
    monkeypatch.setattr(processes, "_is_process_alive", lambda _pid: True)
    monkeypatch.setattr(probes, "_fetch_health", lambda _port: None)
    process = SimpleNamespace(
        pid=42, create_time=lambda: 456.0, terminate=lambda: pytest.fail("signalled ambiguous PID")
    )
    monkeypatch.setattr(psutil, "Process", lambda _pid: process)
    with pytest.raises(daemon_ops.DaemonCommandError) as error:
        stopping._stop_existing(lock)
    assert error.value.payload["details"]["reason"] == "identity_unverified"
    assert json.loads(lock.read_text()) == record


@pytest.mark.skipif(identity.sys.platform != "darwin", reason="macOS native process identity")
def test_macos_owner_survives_clock_adjustment_in_persistent_observer(monkeypatch):
    import os

    from psutil import _psosx

    record = {"process_started_at": identity.psutil.Process().create_time()}
    marker = identity.process_start_marker(os.getpid())
    if marker:
        record["process_start_marker"] = marker
    for offset in (1, -1, 10, -10, 0):
        monkeypatch.setattr(_psosx, "INIT_BOOT_TIME", _psosx.boot_time() + offset)
        assert identity.recorded_process_matches(identity.psutil.Process(), record) is True


@pytest.mark.skipif(identity.sys.platform != "darwin", reason="macOS native process identity")
def test_macos_shipped_descriptor_survives_observer_clock_adjustment(monkeypatch):
    from psutil import _psosx

    record = {"process_started_at": identity.psutil.Process().create_time()}
    monkeypatch.setattr(_psosx, "INIT_BOOT_TIME", _psosx.boot_time() + 2)
    assert identity.recorded_process_matches(identity.psutil.Process(), record) is True


@pytest.mark.parametrize("birth,boot,expected", [
    ((100, 23), "boot-a", "darwin:boot-a:100:23"),
    ((101, 23), "boot-a", "darwin:boot-a:101:23"),
    ((100, 23), "boot-b", "darwin:boot-b:100:23"),
    (None, "boot-a", None),
])
def test_macos_marker_distinguishes_process_birth_and_boot(monkeypatch, birth, boot, expected):
    from local_runtime.runtime import darwin_process_identity as native

    monkeypatch.setattr(native, "process_birth", lambda pid: birth)
    monkeypatch.setattr(native, "boot_session", lambda: boot)
    assert native.process_marker(42) == expected


def test_macos_unreadable_identity_does_not_use_adjusted_timestamp(monkeypatch):
    from local_runtime.runtime import darwin_process_identity as native

    monkeypatch.setattr(identity.sys, "platform", "darwin")
    monkeypatch.setattr(native, "process_birth", lambda pid: None)
    process = SimpleNamespace(pid=42, create_time=lambda: pytest.fail("used adjusted time"))
    assert identity.recorded_process_matches(process, {"process_started_at": 123.0}) is None


@pytest.mark.skipif(identity.sys.platform != "darwin", reason="macOS daemon lifecycle")
@pytest.mark.parametrize("shipped_descriptor", [False, True])
def test_macos_daemon_watch_reuse_and_stop_across_clock_changes(tmp_path, shipped_descriptor):
    import json
    import os
    import selectors
    import subprocess
    import sys

    child = Path(__file__).with_name("_daemon_control_process.py")
    env = {**os.environ, "DAEMON_CONTROL_TEST_ROOT": str(tmp_path),
           "CAIRNLY_HOME": str(tmp_path), "CAIRNLY_DATA_DIR": str(tmp_path / "data"),
           "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
           "CAIRNLY_RUNTIME_LOG_DIR": str(tmp_path / "logs"), "CAIRNLY_LOG_DIR": str(tmp_path / "app-logs"),
           "LOAD_INFRA_ENV": "0", "DEV_MODE": "true"}
    for key in list(env):
        if key.startswith(("PYAPP", "DAEMON_TEST_", "CAIRNLY_RUNTIME_INSTANCE", "CAIRNLY_RUNTIME_CLIENT")):
            env.pop(key)
    # Only this observer's cached clock changes; the OS clock and daemon do not.
    offset_file = tmp_path / "clock-offset"
    offset_file.write_text("0")
    wrapper = tmp_path / "observer.py"
    wrapper.write_text(
        "import runpy, sys\nfrom pathlib import Path\nfrom psutil import _psosx\n"
        f"bootstrap = runpy.run_path({str(child)!r})\nbootstrap['configure_process']()\n"
        "class ClockInput:\n"
        " def readline(self, size):\n"
        "  line = sys.__stdin__.readline(size)\n"
        f"  _psosx.INIT_BOOT_TIME = _psosx.boot_time() + float(Path({str(offset_file)!r}).read_text())\n"
        "  return line\n"
        "sys.stdin = ClockInput()\nbootstrap['cli'].main()\n"
    )

    def run(*args):
        result = subprocess.run([sys.executable, str(child), *args, "--json"],
                                env=env, capture_output=True, text=True, timeout=budget(60))
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    observer = None
    try:
        initial = run("ensure", "--timeout", cli_timeout(40))
        if shipped_descriptor:
            for path in (tmp_path / "data").rglob("*.lock.json"):
                record = json.loads(path.read_text())
                record.pop("process_start_marker", None)
                path.write_text(json.dumps(record))
            # The data-scoped owner must suffice without a versioned record.
            for path in (tmp_path / "runtime").rglob("runtime.lock"):
                path.unlink()
        observer = subprocess.Popen([sys.executable, str(wrapper), "status", "--watch", "--json"],
                                    env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, text=True)
        with selectors.DefaultSelector() as selector:
            selector.register(observer.stdout, selectors.EVENT_READ)

            def poll():
                observer.stdin.write("\n")
                observer.stdin.flush()
                assert selector.select(budget(15)), "status observer did not respond"
                line = observer.stdout.readline()
                assert line, observer.stderr.read()
                return json.loads(line)

            for offset in (0, 1, -1, 10, -10, 0):
                offset_file.write_text(str(offset))
                for _ in range(3):  # Three polls previously triggered Desktop recovery.
                    status = poll()
                    assert status["running"] and status["healthy"] and status["ready"], status
                    assert status["pid"] == initial["pid"]
                reused = run("ensure", "--timeout", cli_timeout(10))
                assert reused["already_running"] and reused["pid"] == initial["pid"]
                assert reused["token"] == initial["token"]
            assert run("stop") == {"ok": True}
            assert poll()["running"] is False
    finally:
        try:
            if observer:
                try:
                    observer.communicate(timeout=15)  # EOF retires only the read-only observer.
                except subprocess.TimeoutExpired:
                    observer.kill()
                    observer.communicate(timeout=5)
        finally:
            run("stop")


@pytest.mark.skipif(identity.sys.platform != "darwin", reason="macOS native process identity")
def test_macos_marker_rejects_a_different_live_process():
    import os
    import subprocess
    import sys

    record = {"process_start_marker": identity.process_start_marker(os.getpid())}
    assert record["process_start_marker"]
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        assert identity.recorded_process_matches(identity.psutil.Process(child.pid), record) is False
    finally:
        child.terminate()
        child.wait(timeout=5)


@pytest.mark.parametrize("result", [0, -1, 1])
def test_macos_failed_or_truncated_kernel_read_is_ambiguous(monkeypatch, result):
    from local_runtime.runtime import darwin_process_identity as native

    monkeypatch.setattr(native, "_libproc", lambda: SimpleNamespace(proc_pidinfo=lambda *args: result))
    assert native.process_birth(42) is None
    assert native.process_marker(42) is None
