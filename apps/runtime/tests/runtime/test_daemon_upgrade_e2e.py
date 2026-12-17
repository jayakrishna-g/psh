"""Reproduce the installed Beta's version-directory upgrade with real daemons."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from threading import Thread

import httpx
import psutil
import pytest

from tests.runtime._deadlines import budget, cli_timeout
from tests.runtime.test_daemon_control_e2e import _parse_one_result


@pytest.mark.parametrize(
    "lease_aware,failed_worker,unreachable,scope,legacy_exits,reused_pid",
    [
        pytest.param(False, False, False, "control-user", False, False, id="legacy-upgrade"),
        pytest.param(False, True, False, "control-user", False, False, id="failed-worker-recovery"),
        pytest.param(True, False, False, "control-user", False, False, id="lease-aware-upgrade"),
        pytest.param(False, False, True, "control-user", False, False, id="legacy-health-unreachable"),
        pytest.param(False, False, False, None, False, False, id="beta-onboarding-upgrade"),
        pytest.param(False, True, False, None, False, False, id="beta-onboarding-already-failed"),
        pytest.param(False, True, False, "control-user", True, False, id="failed-worker-after-legacy-exits"),
        pytest.param(False, False, False, "control-user", False, True, id="legacy-reused-pid"),
    ],
)
def test_cli_upgrade_retires_previous_version_and_recovers_failed_worker(
    tmp_path,
    lease_aware,
    failed_worker,
    unreachable,
    scope,
    legacy_exits,
    reused_pid,
    missing_record=False,
    legacy_descriptor=False,
    shipped_package=None,
    shipped_python=None,
    desktop_environment=False,
):
    bootstrap = tmp_path / "bootstrap"
    bootstrap.mkdir()
    (bootstrap / "sitecustomize.py").write_text(
        "import os, sys\n"
        "if package := os.environ.get('DAEMON_TEST_SHIPPED_PACKAGE'):\n"
        " sys.path.insert(0, os.path.dirname(package))\n"
        "from tests.runtime._daemon_control_process import configure_process, get_cli, set_cli\n"
        "command = get_cli('_runtime_command_args')\n"
        "configure_process()\n"
        "set_cli('_runtime_command_args', command)\n"
    )
    runtime = Path(__file__).resolve().parents[2]
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PSH_", "RUNTIME_", "PYAPP"))}
    env.update(
        {
            "PYTHONPATH": os.pathsep.join(map(str, (bootstrap, runtime, runtime.parents[1] / "packages" / "sdk"))),
            "DAEMON_CONTROL_TEST_ROOT": str(tmp_path),
            "DAEMON_TEST_UNSCOPED": "1" if scope is None else "0",
            "PSH_DATA_DIR": str(tmp_path / "data"),
            "PSH_RUNTIME_HOME": str(tmp_path / "runtime"),
            "PSH_LOG_DIR": str(tmp_path / "logs"),
            "PSH_VARIANT_FILE": str(Path(__file__).resolve().parents[4] / "config" / "variant.beta.json"),
            "PSH_RUNTIME_CLIENT_ID": "desktop",
            "PSH_RUNTIME_INSTANCE": "desktop",
            "PSH_RUNTIME_CLIENT_UID": "upgrade-profile",
            "LOAD_INFRA_ENV": "0",
            "DEV_MODE": "true",
            "PYTHONUNBUFFERED": "1",
        }
    )
    previous_env = {
        **env,
        "DAEMON_TEST_VERSION": "26.908.0-beta.2",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PSH_RUNTIME_VERSION": "26.908.0-beta.2",
        "DAEMON_TEST_PRE_LEASE": "0" if lease_aware else "1",
        "DAEMON_TEST_LEGACY_DESCRIPTOR": "1" if legacy_descriptor else "0",
        "DAEMON_TEST_SHIPPED_PACKAGE": str(shipped_package) if shipped_package else "",
    }
    current_env = {
        **env,
        "DAEMON_TEST_VERSION": "26.909.0-beta.5",
        "PSH_RUNTIME_VERSION": "26.909.0-beta.5",
    }
    if desktop_environment:
        # Use Desktop's production environment builder, including its explicit
        # instance/log IDs. A Python-only launch does not reproduce this path.
        script = (
            "import { runtimeInstanceEnv } from './src/node-runtime/runtime-bootstrap.ts';"
            "console.log(JSON.stringify(runtimeInstanceEnv(JSON.parse(process.argv[1]))));"
        )
        variant = json.loads((runtime.parents[1] / "config" / "variant.beta.json").read_text())
        for child_env in (previous_env, current_env):
            options = {
                "variant": variant,
                "clientName": "desktop",
                "clientUid": "upgrade-profile",
                "requiredRuntimeVersion": child_env["PSH_RUNTIME_VERSION"],
                "scopeUserId": scope,
            }
            result = subprocess.run(
                ["node", "--import", "tsx", "--input-type=module", "-e", script, json.dumps(options)],
                cwd=runtime.parents[1] / "packages" / "runtime-bindings",
                env=child_env,
                capture_output=True,
                text=True,
                timeout=budget(20),
                check=True,
            )
            child_env.update(json.loads(result.stdout))
            assert child_env["PSH_RUNTIME_LOG_ID"] == child_env["PSH_RUNTIME_INSTANCE_ID"]
    processes = []
    controllers = []
    scope_args = ["--user-id", scope] if scope else []

    def run(child_env, *args):
        # Installed native dependencies must use their matching Python ABI.
        # The upgrading controller still runs this checkout's interpreter.
        interpreter = shipped_python if shipped_python and child_env is previous_env else sys.executable
        child = subprocess.Popen(
            [str(interpreter), "-m", "local_runtime", *args, *scope_args, "--json"],
            env=child_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        controllers.append(child)
        stdout, stderr = child.communicate(timeout=budget(55))
        result = subprocess.CompletedProcess(child.args, child.returncode, stdout, stderr)
        payload = _parse_one_result(result)
        assert result.returncode == 0, f"{payload}\n{stderr}"
        if payload.get("pid"):
            processes.append(psutil.Process(payload["pid"]))
        return payload

    try:
        current_lock = Path(run(current_env, "status")["lock_path"])
        old = run(previous_env, "ensure", "--timeout", cli_timeout(35))
        old_process = processes[-1]
        old_lock = Path(old["lock_path"])
        assert old_lock != current_lock, "production version-based discovery must select different instances"
        old_record = json.loads(old_lock.read_text())
        assert ("process_started_at" in old_record) == lease_aware
        assert ("scope_user_id" in old_record) == lease_aware
        assert ("db_path" in old_record) == lease_aware
        assert old["ready"] and old["version"] == "26.908.0-beta.2"

        project = tmp_path / "project"
        project.mkdir()
        with httpx.Client(trust_env=False, timeout=5) as client:
            headers = {"Authorization": f"Bearer {old['token']}"}
            response = client.post(
                f"http://127.0.0.1:{old['port']}/api/workspaces", headers=headers, json={"workspace_root": str(project)}
            )
            assert response.status_code == 200, response.text
            workspace = response.json()
            chats_path = f"/api/workspaces/{workspace['workspace_id']}/chats"
            response = client.post(
                f"http://127.0.0.1:{old['port']}{chats_path}",
                headers=headers,
                json={"title": "Keep this chat through the Beta upgrade"},
            )
            assert response.status_code == 200, response.text
            chat = response.json()
        data = tmp_path / "data" / scope if scope else tmp_path / "data"
        transcript = data / "workspaces" / workspace["workspace_id"] / "chats" / chat["chat_id"] / "segment-000.jsonl"
        original_transcript = transcript.read_bytes()
        if missing_record:
            import shutil

            shutil.rmtree(old_lock.parent)  # Even the old version directory may be gone.
        unrelated = None
        if reused_pid:
            assert run(previous_env, "stop") == {"ok": True}
            # It must outlive the whole upgrade, however slow the host; cleanup kills it.
            unrelated = subprocess.Popen([sys.executable, "-c", f"import time; time.sleep({budget(60)})"])
            controllers.append(unrelated)
            processes.append(psutil.Process(unrelated.pid))
            # Simulate PID reuse in the real shipped record. The unrelated
            # process starts after publication and the old port is closed.
            old_lock.write_text(json.dumps({**old_record, "pid": unrelated.pid}))
        if unreachable:
            old_process.suspend()

        if failed_worker:
            with (tmp_path / "failed-worker.log").open("w") as output:
                worker = subprocess.Popen(
                    [sys.executable, "-m", "local_runtime", "serve", *scope_args, "--require-auth"],
                    env=current_env,
                    stdout=output,
                    stderr=output,
                )
            controllers.append(worker)
            # Reap this directly launched child when the independent CLI stops
            # it, just as init reaps the detached workers used in production.
            Thread(target=worker.wait, daemon=True).start()
            processes.append(psutil.Process(worker.pid))
            path = current_lock
            deadline = time.monotonic() + budget(25)
            with httpx.Client(trust_env=False, timeout=1) as client:
                while True:
                    assert worker.poll() is None, (tmp_path / "failed-worker.log").read_text()[-3000:]
                    try:
                        record = json.loads(path.read_text())
                        response = client.get(f"http://127.0.0.1:{record['port']}/ready")
                        if (
                            response.status_code == 503
                            and response.json().get("code") == "runtime_storage_initialization_failed"
                        ):
                            break
                    except (FileNotFoundError, ValueError, httpx.HTTPError):
                        pass
                    assert time.monotonic() < deadline, "failed worker never exposed the legacy ownership error"
                    time.sleep(0.05)

        if legacy_exits:
            # The predecessor exits independently after the new worker failed;
            # this must not depend on an upgrade candidate still being alive.
            with httpx.Client(trust_env=False, timeout=3) as client:
                response = client.post(f"http://127.0.0.1:{old['port']}/api/runtime/shutdown")
                assert response.status_code == 200
            old_process.wait(timeout=budget(10))

        if unreachable:
            refused = subprocess.run(
                [sys.executable, "-m", "local_runtime", "ensure", *scope_args, "--json", "--timeout", cli_timeout(5)],
                env=current_env,
                capture_output=True,
                text=True,
                timeout=budget(20),
            )
            assert refused.returncode != 0
            assert _parse_one_result(refused)["error"] == "runtime_storage_owned"
            assert old_process.is_running()
            assert old_lock.exists() is (not missing_record)
            assert not current_lock.exists(), "unknown ownership must prevent a second worker"
            old_process.resume()

        upgraded = run(current_env, "ensure", "--timeout", cli_timeout(35))
        assert upgraded["ready"] and upgraded["version"] == "26.909.0-beta.5"
        assert upgraded["pid"] != old["pid"]
        assert not old_process.is_running() or old_process.status() == psutil.STATUS_ZOMBIE
        assert not old_lock.exists()
        with httpx.Client(trust_env=False, timeout=3) as client:
            ready = client.get(f"http://127.0.0.1:{upgraded['port']}/ready")
            assert ready.status_code == 200 and ready.json()["pid"] == upgraded["pid"]
            response = client.get(
                f"http://127.0.0.1:{upgraded['port']}{chats_path}",
                headers={"Authorization": f"Bearer {upgraded['token']}"},
            )
            assert response.status_code == 200, response.text
            assert [(item["chat_id"], item["title"]) for item in response.json()] == [(chat["chat_id"], chat["title"])]
        assert transcript.read_bytes() == original_transcript
        if missing_record:
            # Same-version reuse no longer depends on the compatibility record.
            Path(upgraded["lock_path"]).unlink(missing_ok=True)
            reused = run(current_env, "ensure", "--timeout", cli_timeout(5))
            assert reused["pid"] == upgraded["pid"] and reused["token"] == upgraded["token"]
        assert run(current_env, "stop") == {"ok": True}
        if unrelated is not None:
            assert unrelated.poll() is None, "stale-lock cleanup must not signal the unrelated process"
    finally:
        # A failing pre-fix ensure can leave a worker serving /ready 503 and
        # return no PID. Capture its exact identity from our isolated lock so
        # the red regression run also cleans up every worker it launched.
        for path in (tmp_path / "runtime/instances").glob("*/runtime.lock"):
            try:
                record = json.loads(path.read_text())
                if "db_path" not in record:
                    continue  # Legacy processes were captured when ensure returned.
                assert Path(record["db_path"]).resolve().is_relative_to(tmp_path.resolve())
                process = psutil.Process(record["pid"])
                if process.create_time() == record.get("process_started_at"):
                    processes.append(process)
            except (FileNotFoundError, psutil.NoSuchProcess):
                pass
        # These Process objects retain the creation time captured at launch;
        # cleanup cannot target another process after PID reuse.
        for process in reversed(processes):
            try:
                if process.is_running():
                    process.kill()
                    process.wait(timeout=5)
            except psutil.NoSuchProcess:
                pass
        for child in controllers:
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)


@pytest.mark.parametrize("scope", [None, "control-user"])
@pytest.mark.parametrize("legacy_descriptor", [False, True], ids=["complete-owner", "shipped-beta-owner"])
def test_upgrade_and_reuse_without_instance_record(tmp_path, scope, legacy_descriptor):
    test_cli_upgrade_retires_previous_version_and_recovers_failed_worker(
        tmp_path,
        lease_aware=True,
        failed_worker=False,
        unreachable=False,
        scope=scope,
        legacy_exits=False,
        reused_pid=False,
        missing_record=True,
        legacy_descriptor=legacy_descriptor,
    )


@pytest.mark.skipif(
    not os.environ.get("PSH_TEST_LEGACY_PACKAGE"), reason="requires an installed legacy Runtime package"
)
@pytest.mark.parametrize("scope", [None, "control-user"])
def test_installed_legacy_package_handover_without_instance_record(tmp_path, scope):
    package = Path(os.environ["PSH_TEST_LEGACY_PACKAGE"]).resolve()
    assert (package / "cli.py").is_file()
    assert package != Path(__file__).resolve().parents[2] / "local_runtime"
    interpreter = os.environ.get("PSH_TEST_LEGACY_PYTHON")
    if interpreter:
        assert Path(interpreter).is_file()
    test_cli_upgrade_retires_previous_version_and_recovers_failed_worker(
        tmp_path,
        lease_aware=True,
        failed_worker=False,
        unreachable=False,
        scope=scope,
        legacy_exits=False,
        reused_pid=False,
        missing_record=True,
        shipped_package=package,
        shipped_python=interpreter,
        desktop_environment=os.environ.get("PSH_TEST_DESKTOP_ENV") == "1",
    )


@pytest.mark.parametrize("scope", [None, "control-user"])
def test_desktop_launcher_upgrades_legacy_owner_with_missing_record(tmp_path, scope):
    test_cli_upgrade_retires_previous_version_and_recovers_failed_worker(
        tmp_path,
        lease_aware=True,
        failed_worker=False,
        unreachable=False,
        scope=scope,
        legacy_exits=False,
        reused_pid=False,
        missing_record=True,
        legacy_descriptor=True,
        desktop_environment=True,
    )


@pytest.mark.parametrize("scope", [None, "control-user"])
def test_prelease_daemon_without_record_is_retired_before_upgrade(tmp_path, scope):
    test_cli_upgrade_retires_previous_version_and_recovers_failed_worker(
        tmp_path,
        lease_aware=False,
        failed_worker=False,
        unreachable=False,
        scope=scope,
        legacy_exits=False,
        reused_pid=False,
        missing_record=True,
        desktop_environment=True,
    )


def test_unreachable_prelease_owner_without_record_blocks_then_recovers(tmp_path):
    test_cli_upgrade_retires_previous_version_and_recovers_failed_worker(
        tmp_path,
        lease_aware=False,
        failed_worker=False,
        unreachable=True,
        scope=None,
        legacy_exits=False,
        reused_pid=False,
        missing_record=True,
        desktop_environment=True,
    )
