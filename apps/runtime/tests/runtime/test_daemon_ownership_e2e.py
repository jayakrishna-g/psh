from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import httpx
import psutil
import pytest

from tests.runtime._deadlines import budget

CHILD = Path(__file__).with_name("_ownership_process.py")


def test_competing_cli_starts_one_owner_stages_live_auth_and_recovers_after_death(tmp_path):
    env = {
        **os.environ,
        "OWNERSHIP_TEST_ROOT": str(tmp_path),
        "CAIRNLY_DATA_DIR": str(tmp_path / "data"),
        "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
        "CAIRNLY_LOG_DIR": str(tmp_path / "logs"),
        "LOAD_INFRA_ENV": "0",
        "DEV_MODE": "true",
    }
    children, outputs, servers = [], [], []

    def launch(name, *, stage=False):
        output = (tmp_path / f"{name}.log").open("w")
        outputs.append(output)
        child = subprocess.Popen(
            [sys.executable, str(CHILD)],
            stdout=output,
            stderr=subprocess.STDOUT,
            env={
                **env,
                "OWNERSHIP_TEST_CLIENT": name,
                "CAIRNLY_RUNTIME_CLIENT_UID": name,
                "OWNERSHIP_TEST_STAGE": "1" if stage else "",
            },
        )
        children.append(child)
        return child

    def wait_ready(candidates):
        deadline = time.monotonic() + budget(30)
        with httpx.Client(trust_env=False, timeout=0.3) as client:
            while time.monotonic() < deadline:
                for name, child in candidates:
                    if child.poll() is not None:
                        continue
                    try:
                        paths = json.loads((tmp_path / f"{name}-paths.json").read_text())
                        lock = json.loads(Path(paths["lock"]).read_text())
                        url = f"http://127.0.0.1:{lock['port']}"
                        health = client.get(url + "/health").json()
                        if (
                            health["pid"] == lock["pid"]
                            and (health["pid"] == child.pid or child.pid in
                                 {p.pid for p in psutil.Process(health["pid"]).parents()})
                            and client.get(url + "/ready").status_code == 200
                        ):
                            servers.append(psutil.Process(health["pid"]))
                            return child, url, lock["token"], health["storage_owner_id"], paths
                    except (OSError, ValueError, KeyError, httpx.HTTPError, psutil.Error):
                        pass
                time.sleep(0.05)
        pytest.fail(
            "No Runtime became ready: "
            + "\n".join(p.read_text()[-1500:] for p in tmp_path.glob("*.log"))
        )

    try:
        first, second = launch("first"), launch("second")
        winner, url, token, owner_id, paths = wait_ready([("first", first), ("second", second)])
        loser = second if winner is first else first
        assert loser.wait(timeout=budget(10)) != 0
        assert winner.poll() is None
        # A third process must route credential staging through the live owner,
        # so its cached identity and persisted credential advance together.
        staged = launch("stage", stage=True)
        assert staged.wait(timeout=budget(15)) == 0, (tmp_path / "stage.log").read_text()[-1500:]
        with httpx.Client(trust_env=False, timeout=5) as client:
            assert (
                client.post(
                    url + "/api/auth/stage-session",
                    json={
                        "user_id": "user1",
                        "payload": {"session_token": "unauthorized"},
                    },
                ).status_code
                == 401
            )
            headers = {"Authorization": f"Bearer {token}"}
            assert client.get(url + "/api/auth/whoami", headers=headers).json()["id"] == "user1"
            assert (
                client.get(url + "/api/auth/session-token", headers=headers).json()["session_token"]
                == "isolated-test-session"
            )
            assert (
                client.post(
                    url + "/api/auth/stage-session",
                    headers=headers,
                    json={
                        "user_id": "another-user",
                        "payload": {"session_token": "mismatched"},
                    },
                ).status_code
                == 409
            )
        servers[-1].kill()
        winner.wait(timeout=budget(5))
        restarted = launch("restarted")
        _, next_url, next_token, next_owner, next_paths = wait_ready([("restarted", restarted)])
        assert next_owner != owner_id
        assert next_paths["database"] == paths["database"]
        with httpx.Client(trust_env=False, timeout=5) as client:
            assert (
                client.get(
                    next_url + "/api/auth/session-token",
                    headers={
                        "Authorization": f"Bearer {next_token}",
                    },
                ).json()["session_token"]
                == "isolated-test-session"
            )
    finally:
        for server in servers:
            try:
                server.kill()
            except psutil.NoSuchProcess:
                pass
        for child in children:
            if child.poll() is None:
                child.terminate()
        for child in children:
            try:
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
        for output in outputs:
            output.close()
