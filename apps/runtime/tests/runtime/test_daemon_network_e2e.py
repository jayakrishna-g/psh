"""Real CLI/ASGI connectivity recovery against isolated, faulting HTTP peers.

These exercise network effects, not a native VPN driver or Windows policy.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import psutil
import pytest

from tests.runtime._deadlines import budget, cli_timeout

CHILD = Path(__file__).with_name("_daemon_control_process.py")
TARGETS = ("gateway", "auth", "internet")


@pytest.fixture
def fault_peer():
    modes: dict[str, int | str] = dict.fromkeys(TARGETS, "drop")
    release = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_HEAD(self):
            mode = modes.get(self.path.split("/")[1], 503)
            if mode == "drop":
                self.close_connection = True
                return
            if mode == "stall":
                release.wait(8)
                self.close_connection = True
                return
            self.send_response(int(mode))
            self.send_header("Content-Length", "2")
            self.end_headers()
            if self.command == "GET":
                self.wfile.write(b"{}")

        do_GET = do_HEAD

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", modes
    finally:
        release.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.fixture
def daemon(tmp_path, fault_peer):
    peer_url, _ = fault_peer
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CAIRNLY_RUNTIME_", "PYAPP"))}
    env.update(
        {
            "DAEMON_CONTROL_TEST_ROOT": str(tmp_path),
            "CAIRNLY_DATA_DIR": str(tmp_path / "data"),
            "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
            "CAIRNLY_RUNTIME_LOG_DIR": str(tmp_path / "logs"),
            "CAIRNLY_LOG_DIR": str(tmp_path / "app-logs"),
            "CAIRNLY_RUNTIME_CLIENT_UID": "network-e2e",
            "LOAD_INFRA_ENV": "0",
            "DEV_MODE": "true",
            # No inherited corporate proxy or credentials participate in this test.
            "HTTP_PROXY": "",
            "HTTPS_PROXY": "",
            "ALL_PROXY": "",
            "http_proxy": "",
            "https_proxy": "",
            "all_proxy": "",
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
    )
    for target in TARGETS:
        env[f"DAEMON_TEST_{target.upper()}_URL"] = f"{peer_url}/{target}"

    def control(*args, proxy=False):
        command_env = dict(env)
        if proxy:
            command_env.update(
                HTTP_PROXY="http://127.0.0.1:1",
                HTTPS_PROXY="http://127.0.0.1:1",
                ALL_PROXY="http://127.0.0.1:1",
                NO_PROXY="",
                no_proxy="",
            )
        result = subprocess.run(
            [sys.executable, str(CHILD), *args, "--user-id", "control-user", "--json"],
            env=command_env,
            capture_output=True,
            text=True,
            timeout=budget(45),
        )
        assert len(result.stdout.splitlines()) == 1, result.stderr
        payload = json.loads(result.stdout)
        assert result.returncode == 0, f"{payload}\n{result.stderr}"
        return payload

    try:
        yield control
    finally:
        try:
            control("stop", proxy=True)
        finally:
            # Fallback only targets this test's recorded process generation.
            for lock_path in (tmp_path / "runtime").rglob("runtime.lock"):
                lock = json.loads(lock_path.read_text())
                assert Path(lock["db_path"]).resolve().is_relative_to(tmp_path.resolve())
                try:
                    proc = psutil.Process(lock["pid"])
                    if proc.create_time() == lock.get("process_started_at"):
                        proc.kill()
                        proc.wait(timeout=5)
                except psutil.NoSuchProcess:
                    pass


def test_daemon_survives_outage_split_routes_flapping_and_half_open_peers(daemon, fault_peer):
    _, modes = fault_peer
    initial = daemon("ensure", "--timeout", cli_timeout(35))
    assert initial["ready"] is True
    with httpx.Client(
        base_url=f"http://127.0.0.1:{initial['port']}",
        trust_env=False,
        timeout=8,
        headers={"Authorization": f"Bearer {initial['token']}"},
    ) as client:

        def sample():
            started = time.monotonic()
            response = client.post("/health/recheck")
            response.raise_for_status()
            assert time.monotonic() - started < 6, "connectivity recheck exceeded deadline"
            assert client.get("/ready").status_code == 200
            health = client.get("/health").json()
            assert (health["pid"], health["storage_owner_id"]) == (
                initial["pid"],
                initial["storage_owner_id"],
            )
            return response.json()["connectivity"]

        # Cold start works with every remote dependency unreachable.
        for _ in range(3):
            status = sample()
        assert status["effective"]["gateway_reachable"] is False

        modes.update(dict.fromkeys(TARGETS, 200))
        assert sample()["effective"]["gateway_reachable"] is True

        # Unreachable Cairnly services must not erase public Internet facts.
        modes.update(gateway="drop", auth="drop")
        for _ in range(3):
            status = sample()
        assert status["effective"]["internet_reachable"] is True
        assert status["effective"]["gateway_reachable"] is False

        # Service failures remain separate from route failures and from auth.
        modes.update(dict.fromkeys(TARGETS, 200))
        sample()
        modes["gateway"] = 503
        for _ in range(3):
            status = sample()
        assert status["effective"]["reasons"]["gateway_reachable"] == "http_503"
        assert status["effective"]["auth_reachable"] is True
        modes.update(gateway=200, auth=503)
        for _ in range(3):
            status = sample()
        assert status["effective"]["gateway_reachable"] is True
        assert status["effective"]["auth_reachable"] is False

        # Short flaps recover in this same daemon, with bounded hysteresis.
        modes["auth"] = 200
        sample()
        for _ in range(3):
            modes["gateway"] = "drop"
            assert sample()["observed"]["gateway_reachable"] is False
            modes["gateway"] = 200
            assert sample()["effective"]["gateway_reachable"] is True

        # TCP accepts but never answers: recheck stays bounded, then recovers.
        modes["gateway"] = "stall"
        # Background polling may supersede a recheck. Bound convergence rather
        # than assuming every requested sample advances committed hysteresis.
        samples = []
        for _ in range(6):
            status = sample()
            samples.append(status)
            if status["effective"]["gateway_reachable"] is False:
                break
        assert status["effective"]["gateway_reachable"] is False, samples
        assert status["effective"]["reasons"]["gateway_reachable"] == "timeout", samples
        modes["gateway"] = 200
        assert sample()["effective"]["gateway_reachable"] is True

    # MR !544 proxy trap: local CLI control must bypass a broken proxy even
    # when NO_PROXY is empty. No process replacement should be necessary.
    status = daemon("status", proxy=True)
    assert status["ready"] is True and status["pid"] == initial["pid"]
    reused = daemon("ensure", "--timeout", cli_timeout(10), proxy=True)
    assert reused["pid"] == initial["pid"] and reused["already_running"] is True
    assert daemon("stop", proxy=True) == {"ok": True}
