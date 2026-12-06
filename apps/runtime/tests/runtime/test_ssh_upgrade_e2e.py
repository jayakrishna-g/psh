"""The SSH stage-auth -> remote-up sequence must upgrade the serving owner."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import httpx
import psutil
import pytest

from tests.runtime._deadlines import budget, cli_timeout
from tests.runtime.test_daemon_control_e2e import _parse_one_result


@pytest.mark.parametrize("missing_record,legacy_descriptor,prelease,legacy_stable", [
    (False, False, False, False), (True, False, False, False),
    (False, True, False, False), (True, True, False, False),
    (True, False, True, False), (False, False, True, False),
    (False, False, True, True),
])
def test_ssh_upgrade_after_auth_staging_replaces_old_owner_and_preserves_data(tmp_path, missing_record, legacy_descriptor, prelease, legacy_stable):
    old_version = "26.703.0-beta.626060526" if legacy_stable else "26.909.0-beta.23"
    new_version = "26.911.2" if legacy_stable else "26.909.0-beta.27"
    bootstrap = tmp_path / "bootstrap"
    bootstrap.mkdir()
    (bootstrap / "sitecustomize.py").write_text(
        "from tests.runtime._daemon_control_process import configure_process, get_cli, set_cli\n"
        "command = get_cli('_runtime_command_args')\n"
        "configure_process()\n"
        "set_cli('_runtime_command_args', command)\n"
        "import os\n"
        "if os.environ.get('DAEMON_TEST_MULTIPLE_LEGACY') == '1' and os.environ.get('DAEMON_TEST_PRE_LEASE') == '1':\n"
        "    from local_runtime import main\n"
        "    # Shipped old workers had neither storage leases nor the later legacy-writer guard.\n"
        "    main.assert_no_legacy_writer = lambda settings: None\n"
        "    # ...nor the per-data-directory lock that now keeps one data dir to a\n"
        "    # single runtime, so the fabrication drops that too: without it the\n"
        "    # first peer refuses to boot on the data dir the previous one serves.\n"
        "    # main takes FileLock for that one lock and nothing else.\n"
        "    real_file_lock = main.FileLock\n"
        "    class UncontendedLock:\n"
        "        def __init__(self, path):\n"
        "            self.lock_file = str(path)\n"
        "        def acquire(self, *a, **k):\n"
        "            return self\n"
        "        def release(self, *a, **k):\n"
        "            return None\n"
        "    main.FileLock = lambda path, *a, **k: (\n"
        "        UncontendedLock(path) if str(path).endswith('runtime-data.lock')\n"
        "        else real_file_lock(path, *a, **k))\n"
    )
    runtime = Path(__file__).resolve().parents[2]
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CAIRNLY_", "RUNTIME_", "PYAPP"))}
    env.update({
        "PYTHONPATH": os.pathsep.join(map(str, (bootstrap, runtime, runtime.parents[1] / "packages" / "cairnly-sdk"))),
        "DAEMON_CONTROL_TEST_ROOT": str(tmp_path),
        "CAIRNLY_DATA_DIR": str(tmp_path / "data"),
        "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
        "CAIRNLY_LOG_DIR": str(tmp_path / "logs"),
        "CAIRNLY_VARIANT_FILE": str(runtime.parent / ("variant.prod.json" if legacy_stable else "variant.beta.json")),
        "LOAD_INFRA_ENV": "0", "DEV_MODE": "true", "PYTHONUNBUFFERED": "1",
        "DAEMON_TEST_MULTIPLE_LEGACY": "1" if legacy_stable else "0",
    })
    # Shipped SSH launchers have no Desktop client ID/UID. Their default
    # instance is scoped by release, platform and user on the remote machine.
    assert "CAIRNLY_RUNTIME_CLIENT_UID" not in env
    processes = []
    controllers = []

    def run(version, *args, token=None, scope="control-user"):
        is_old = version != new_version
        child = subprocess.Popen(
            [sys.executable, "-m", "local_runtime", *args, "--user-id", scope,
             *([] if args[0] == "serve" else ["--json"])],
            env={**env, "DAEMON_TEST_VERSION": version, "CAIRNLY_RUNTIME_VERSION": version,
                 "DAEMON_TEST_LEGACY_DESCRIPTOR": "1" if legacy_descriptor and is_old else "0",
                 "DAEMON_TEST_PRE_LEASE": "1" if prelease and is_old else "0",
                 "DAEMON_TEST_STABLE_RECORD": "1" if prelease and not legacy_stable else "0"},
            stdin=subprocess.PIPE if token else subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        controllers.append(child)
        stdout, stderr = child.communicate(input=token, timeout=budget(50))
        result = subprocess.CompletedProcess(child.args, child.returncode, stdout, stderr)
        if result.returncode:
            raise AssertionError(f"{args}: {stdout}\n{stderr}")
        payload = _parse_one_result(result)
        if payload.get("pid"):
            processes.append(psutil.Process(payload["pid"]))
        return payload

    try:
        old = run(old_version, "ensure", "--timeout", cli_timeout(35))
        old_process = processes[-1]
        old_lock = Path(old["lock_path"])
        old_record = json.loads(old_lock.read_text())
        assert "client_uid" not in old_record and "client_id" not in old_record
        project = tmp_path / "project"
        project.mkdir()
        with httpx.Client(trust_env=False, timeout=5) as client:
            headers = {"Authorization": f"Bearer {old['token']}"}
            response = client.post(f"http://127.0.0.1:{old['port']}/api/workspaces", headers=headers,
                                   json={"workspace_root": str(project)})
            assert response.status_code == 200, response.text
            workspace = response.json()
            chats_path = f"/api/workspaces/{workspace['workspace_id']}/chats"
            response = client.post(f"http://127.0.0.1:{old['port']}{chats_path}", headers=headers,
                                   json={"title": "Survive the SSH upgrade"})
            assert response.status_code == 200, response.text
            chat = response.json()
        transcript = (tmp_path / "data/control-user/workspaces" / workspace["workspace_id"]
                      / "chats" / chat["chat_id"] / "segment-000.jsonl")
        original = transcript.read_bytes()

        predecessors = [old_process]
        foreign = None
        if legacy_stable:
            # Historical SSH serve launches did not retire earlier daemons.
            # Reproduce the five same-scope writers and separate-scope owner
            # observed on the stable user's Linux host, with temporary data.
            assert "scope_user_id" not in old_record and "db_path" not in old_record
            for version in ("26.814.2", "26.814.5", "26.821.6", "26.827.4", old_version):
                scope = "other-user" if version == old_version else "control-user"
                peer = run(version, "serve", "--print-port-and-detach", "--require-auth", scope=scope)
                if scope == "other-user":
                    foreign = processes[-1]
                else:
                    predecessors.append(processes[-1])
                with httpx.Client(trust_env=False, timeout=1) as client:
                    for _ in range(round(budget(200))):
                        try:
                            if client.get(f"http://127.0.0.1:{peer['port']}/ready").status_code == 200:
                                break
                        except httpx.HTTPError:
                            pass
                        time.sleep(0.1)
                    else:
                        pytest.fail(f"legacy peer {version} never became ready")
            assert all(p.is_running() and p.status() != psutil.STATUS_ZOMBIE for p in predecessors)

        if missing_record:
            old_lock.unlink()

        staged = run(new_version, "stage-auth", token="isolated-upgrade-session")
        assert staged["ok"]
        if legacy_stable:
            assert all(not p.is_running() or p.status() == psutil.STATUS_ZOMBIE for p in predecessors)
            assert foreign.is_running() and foreign.status() != psutil.STATUS_ZOMBIE
        if prelease:
            assert not old_process.is_running() or old_process.status() == psutil.STATUS_ZOMBIE
        assert staged["reloaded"] is not ((missing_record and legacy_descriptor) or prelease)
        if not ((missing_record and legacy_descriptor) or prelease):
            assert old_process.is_running(), "staging auth should update the current owner"
        upgraded = run(new_version, "remote-up", "--timeout", cli_timeout(35))
        assert upgraded["version"] == new_version
        assert upgraded["pid"] != old["pid"]
        assert upgraded["token"] != old["token"]
        assert upgraded["already_running"] is False
        assert not old_process.is_running() or old_process.status() == psutil.STATUS_ZOMBIE
        assert not old_lock.exists()
        assert transcript.read_bytes() == original
        with sqlite3.connect(tmp_path / "data/control-user/cairnly.db") as db:
            assert db.execute("SELECT id, title FROM chat").fetchall() == [(chat["chat_id"], chat["title"])]
        with httpx.Client(trust_env=False, timeout=5) as client:
            response = client.get(f"http://127.0.0.1:{upgraded['port']}/ready")
            assert response.status_code == 200
            assert response.json()["pid"] == upgraded["pid"]

        if missing_record:
            Path(run(new_version, "status")["lock_path"]).unlink(missing_ok=True)

        # Reconnecting stages auth again and reuses the new daemon.
        assert run(new_version, "stage-auth", token="refreshed-upgrade-session")["reloaded"]
        reused = run(new_version, "remote-up", "--timeout", cli_timeout(5))
        assert reused["pid"] == upgraded["pid"] and reused["already_running"]
        assert reused["token"] == upgraded["token"]
        assert transcript.read_bytes() == original
        local = run(new_version, "ensure", "--timeout", cli_timeout(5))
        assert local["pid"] == reused["pid"] and local["token"] == reused["token"]
        assert local["already_running"] and local["ready"]

        # An explicit local restart must be visible to the next SSH connect.
        restarted = run(new_version, "restart", "--timeout", cli_timeout(35))
        assert restarted["pid"] != reused["pid"] and restarted["token"] != reused["token"]
        remote = run(new_version, "remote-up", "--timeout", cli_timeout(5))
        assert remote["pid"] == restarted["pid"] and remote["token"] == restarted["token"]

        # A crashed worker leaves a launch record; SSH must retire it and start
        # exactly one replacement, which a subsequent local ensure also adopts.
        processes[-1].kill()
        processes[-1].wait(timeout=5)
        recovered = run(new_version, "remote-up", "--timeout", cli_timeout(35))
        assert recovered["pid"] != remote["pid"] and not recovered["already_running"]
        local = run(new_version, "ensure", "--timeout", cli_timeout(5))
        assert local["pid"] == recovered["pid"] and local["token"] == recovered["token"]
        assert transcript.read_bytes() == original
        with sqlite3.connect(tmp_path / "data/control-user/cairnly.db") as db:
            assert db.execute("SELECT id, title FROM chat").fetchall() == [(chat["chat_id"], chat["title"])]
        assert run(new_version, "stop") == {"ok": True}
        assert run(new_version, "status")["running"] is False
        if foreign:
            assert foreign.is_running() and foreign.status() != psutil.STATUS_ZOMBIE
            assert len(list((tmp_path / "runtime/instances").glob("*/runtime.lock"))) == 1
        else:
            assert not list((tmp_path / "runtime/instances").glob("*/runtime.lock"))
    finally:
        for lock in (tmp_path / "runtime/instances").glob("*/runtime.lock"):
            try:
                record = json.loads(lock.read_text())
                if "db_path" in record:
                    assert Path(record["db_path"]).resolve().is_relative_to(tmp_path.resolve())
                process = psutil.Process(record["pid"])
                if process.create_time() == record.get("process_started_at"):
                    processes.append(process)
            except (FileNotFoundError, psutil.NoSuchProcess):
                pass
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
