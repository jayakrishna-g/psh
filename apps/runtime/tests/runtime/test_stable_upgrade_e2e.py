"""Optional real stable 26.903.3 upgrade, with production migrations and synthetic data."""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import httpx
import psutil
import pytest

from tests.runtime._deadlines import budget, cli_timeout

BOOTSTRAP = """\
import os
from pathlib import Path
if os.environ.get('STABLE_AUDIT_ROOT'):
    if os.environ.get('STABLE_AUDIT_CURRENT'):
        from local_runtime import version
        version.get_runtime_version = lambda: '26.910.0'
    from local_runtime import cli
    from local_runtime.settings import RuntimeSettings
    def isolated(**kwargs):
        root = Path(os.environ['STABLE_AUDIT_ROOT']).resolve()
        scope = kwargs.get('scope_user_id')
        data = root/'data'/scope if scope else root/'data'
        s = RuntimeSettings(_env_file=None, dev_mode=False, scope_user_id=scope,
            default_cwd=root, db_path=data/'cairnly.db', auth_path=data/'auth.json',
            api_gateway_url='http://127.0.0.1:1',registry_url='http://127.0.0.1:1',
            supabase_url='http://127.0.0.1:1',
            internet_probe_url='http://127.0.0.1:1',
            web_client_bff_url='http://127.0.0.1:1')
        assert all(p.resolve().is_relative_to(root) for p in [s.db_path,s.lock_path,s.runtime_log_path,s.resolved_data_dir])
        return s
    # Releases before the CLI package split keep the whole CLI in cli.py.
    for module in [cli] if hasattr(cli, 'RuntimeSettings') else [cli.commands, cli.remote_commands]:
        module.RuntimeSettings = isolated
"""


@pytest.mark.skipif(
    not os.environ.get("CAIRNLY_TEST_PRELEASE_PYTHON"),
    reason="requires installed stable 26.903.3 Python",
)
@pytest.mark.parametrize("case", ["normal", "missing-record", "stopped", "crashed"])
def test_installed_stable_handover(tmp_path, case):
    repo = Path(__file__).resolve().parents[4]
    harness = tmp_path / "bootstrap"
    harness.mkdir()
    (harness / "sitecustomize.py").write_text(BOOTSTRAP)
    oldpython = Path(os.environ["CAIRNLY_TEST_PRELEASE_PYTHON"]).resolve()
    newpython = Path(sys.executable)
    variant = json.loads((repo / "variant.prod.json").read_text())
    root = tmp_path
    base = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("CAIRNLY_", "RUNTIME_", "PYAPP", "DAEMON_"))
        and k not in ("PYTHONPATH", "PYTHONHOME")
    }
    base.update(
        STABLE_AUDIT_ROOT=str(root),
        CAIRNLY_HOME=str(root / "data"),
        CAIRNLY_DATA_DIR=str(root / "data"),
        CAIRNLY_RUNTIME_HOME=str(root / "runtime"),
        CAIRNLY_LOG_DIR=str(root / "logs"),
        CAIRNLY_VARIANT_FILE=str(repo / "variant.prod.json"),
        LOAD_INFRA_ENV="0",
        DEV_MODE="false",
        PYTHONDONTWRITEBYTECODE="1",
    )
    script = "import {runtimeInstanceEnv} from './src/node-runtime/runtime-bootstrap.ts';console.log(JSON.stringify(runtimeInstanceEnv(JSON.parse(process.argv[1]))));"

    def env(version, current=False):
        e = base.copy()
        e["CAIRNLY_RUNTIME_VERSION"] = version
        opts = {
            "variant": variant,
            "clientName": "desktop",
            "clientUid": "stable-upgrade-audit",
            "requiredRuntimeVersion": version,
            "scopeUserId": None,
        }
        p = subprocess.run(
            ["node", "--import", "tsx", "--input-type=module", "-e", script, json.dumps(opts)],
            cwd=repo / "packages/runtime-bindings",
            env=e,
            capture_output=True,
            text=True,
            check=True,
        )
        e.update(json.loads(p.stdout))
        e["PYTHONPATH"] = str(harness)
        if current:
            e["STABLE_AUDIT_CURRENT"] = "1"
            e["PYTHONPATH"] += (
                os.pathsep + str(repo / "apps/runtime") + os.pathsep + str(repo / "packages/cairnly-sdk")
            )
        return e

    oldenv, newenv = env("26.903.3"), env("26.910.0", True)
    lock = Path(oldenv["CAIRNLY_RUNTIME_INSTANCE_DIR"]) / "runtime.lock"
    old = None
    current = None
    summary = {"case": case, "root": str(root)}

    def waitready(record):
        for _ in range(200):
            try:
                p = httpx.get(
                    "http://127.0.0.1:" + str(record["port"]) + "/ready",
                    trust_env=False,
                    timeout=0.3,
                )
                if p.status_code == 200:
                    return
            except Exception:
                pass
            time.sleep(0.1)
        raise RuntimeError("not ready")

    def runnew(*args):
        p = subprocess.run(
            [str(newpython), "-m", "local_runtime", *args, "--json"],
            env=newenv,
            capture_output=True,
            text=True,
            timeout=budget(65),
        )
        (root / ("current-" + args[0] + ".stdout")).write_text(p.stdout)
        (root / ("current-" + args[0] + ".stderr")).write_text(p.stderr)
        lines = [json.loads(x) for x in p.stdout.splitlines() if x.startswith("{")]
        return p, lines[-1] if lines else {}

    try:
        with (root / "old.log").open("w") as log:
            old = subprocess.Popen(
                [str(oldpython), "-m", "local_runtime", "serve", "--require-auth"],
                env=oldenv,
                stdout=log,
                stderr=log,
            )
        for _ in range(200):
            if lock.exists():
                break
            if old.poll() is not None:
                raise RuntimeError("old exited " + str(old.returncode))
            time.sleep(0.1)
        record = json.loads(lock.read_text())
        waitready(record)
        summary["old_version"] = record["version"]
        summary["old_pid"] = record["pid"]
        summary["old_has_storage_owner"] = (root / "data/.runtime-owner.lock.json").exists()
        project = root / "project"
        project.mkdir()
        with httpx.Client(
            base_url="http://127.0.0.1:" + str(record["port"]),
            headers={"Authorization": "Bearer " + record["token"]},
            trust_env=False,
            timeout=budget(10),
        ) as c:
            p = c.post("/api/workspaces", json={"workspace_root": str(project)})
            p.raise_for_status()
            workspace = p.json()
            chats = "/api/workspaces/" + workspace["workspace_id"] + "/chats"
            p = c.post(chats, json={"title": "Stable upgrade audit"})
            p.raise_for_status()
            chat = p.json()
        transcript = (
            root
            / "data/workspaces"
            / workspace["workspace_id"]
            / "chats"
            / chat["chat_id"]
            / "segment-000.jsonl"
        )
        before = transcript.read_bytes()
        import sqlite3

        with sqlite3.connect(root / "data/cairnly.db") as d:
            summary["old_db_revision"] = d.execute("select * from alembic_version").fetchall()
        if case == "missing-record":
            lock.unlink()
        if case == "stopped":
            old.terminate()
            old.wait(timeout=budget(15))
        if case == "crashed":
            old.kill()
            old.wait(timeout=budget(15))
            assert lock.exists()
        p, payload = runnew("ensure", "--timeout", cli_timeout(35))
        summary["new_returncode"] = p.returncode
        summary["new_status"] = {
            k: v for k, v in payload.items() if k not in ("token", "auth_token")
        }
        summary["old_still_alive"] = old.poll() is None
        if p.returncode == 0:
            current = payload
            summary["transcript_identical"] = transcript.read_bytes() == before
            summary["new_has_storage_owner"] = (root / "data/.runtime-owner.lock.json").exists()
            with sqlite3.connect(root / "data/cairnly.db") as d:
                summary["new_db_revision"] = d.execute("select * from alembic_version").fetchall()
                summary["db_integrity"] = d.execute("pragma quick_check").fetchall()
            with httpx.Client(
                base_url="http://127.0.0.1:" + str(payload["port"]),
                headers={"Authorization": "Bearer " + payload["token"]},
                trust_env=False,
                timeout=budget(10),
            ) as c:
                p = c.get(chats)
                p.raise_for_status()
                summary["chat_preserved"] = chat["chat_id"] in p.text
            p, reuse = runnew("ensure", "--timeout", cli_timeout(10))
            summary["reused"] = reuse.get("pid") == payload.get("pid")
    finally:
        if current:
            try:
                stop, _ = runnew("stop")
                assert stop.returncode == 0, stop.stderr
            except Exception as e:
                summary["stop_error"] = str(e)
        # Failed startup can leave a worker without returning its PID. Capture
        # only records under this test root and check birth identity before
        # cleaning up, including on the red (pre-fix) run.
        for record_path in (root / "runtime/instances").glob("*/runtime.lock"):
            try:
                record = json.loads(record_path.read_text())
                assert Path(record["db_path"]).resolve().is_relative_to(root.resolve())
                child = psutil.Process(record["pid"])
                if child.create_time() == record.get("process_started_at") and child.is_running():
                    child.kill()
                    child.wait(timeout=10)
            except (FileNotFoundError, psutil.NoSuchProcess):
                pass
        if old and old.poll() is None:
            old.terminate()
            try:
                old.wait(timeout=budget(15))
            except subprocess.TimeoutExpired:
                old.kill()
                old.wait()
        summary["old_test_process_exited"] = old is None or old.poll() is not None
        (root / "summary.json").write_text(json.dumps(summary, indent=2))
        print(json.dumps(summary, indent=2))

    assert summary["old_version"] == "26.903.3"
    assert summary["new_returncode"] == 0, summary
    assert summary["old_still_alive"] is False, summary
    assert summary["transcript_identical"] and summary["chat_preserved"] and summary["reused"]
    assert summary["old_db_revision"] == [("0003",)]
    assert summary["new_db_revision"] == [("0004",)]
    assert summary["db_integrity"] == [("ok",)]
    assert not summary.get("stop_error"), summary
