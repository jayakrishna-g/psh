"""Opt-in ACP acceptance on an SSH host, isolated from installed Cairnly state."""

from __future__ import annotations

import io
import json
import os
import shlex
import subprocess
import zipfile
from dataclasses import dataclass
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(
    os.environ.get("CAIRNLY_RUN_ACP_SSH") != "1", reason="Set CAIRNLY_RUN_ACP_SSH=1 and an SSH target"
)
RUNTIME = Path(__file__).resolve().parents[2]


@dataclass
class Remote:
    ssh: list[str]
    python: str
    root: str

    def run(self, *arguments: str, input: bytes | None = None, timeout: float = 120):
        environment = [f"PYTHONPATH={self.root}", "LOAD_INFRA_ENV=0"]
        for setting, remote_name in (
            ("PATH", "PATH"),
            ("TS_SDK", "CAIRNLY_ACP_TS_SDK"),
            ("QODER_BIN", "CAIRNLY_ACP_QODER_BIN"),
        ):
            value = os.environ.get(f"CAIRNLY_ACP_SSH_{setting}")
            if value:
                environment.append(f"{remote_name}={value}")
        command = f"cd {shlex.quote(self.root)} && exec " + shlex.join(
            ["env", *environment, self.python, *arguments]
        )
        return subprocess.run(
            [*self.ssh, command], input=input, capture_output=True, timeout=timeout
        )

    def prompt(self, text: str, *arguments: str, input: bytes | None = None):
        result = self.run(
            "-m",
            "local_runtime.acp",
            "prompt",
            "--command",
            self.python,
            f"--arg={self.root}/tests/acp/fixtures/sdk_agent.py",
            "--cwd",
            f"{self.root}/workspace 'quoted'",
            "--text",
            text,
            *arguments,
            input=input,
            timeout=30,
        )
        assert result.returncode == 0, result.stderr.decode(errors="replace")
        return [json.loads(line) for line in result.stdout.splitlines()]


@pytest.fixture(scope="module")
def remote():
    target = os.environ["CAIRNLY_ACP_SSH_TARGET"]
    python = os.environ["CAIRNLY_ACP_SSH_PYTHON"]
    assert target and not target.startswith("-"), "Expected an SSH target or config alias"
    assert python.startswith("/"), "CAIRNLY_ACP_SSH_PYTHON must be an absolute remote path"
    ssh = [
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ControlMaster=no",
        "-o",
        "ControlPath=none",
        "-o",
        "ConnectTimeout=10",
    ]
    if identity := os.environ.get("CAIRNLY_ACP_SSH_IDENTITY"):
        assert Path(identity).is_file(), "Missing local SSH identity file"
        ssh.extend(["-o", "IdentitiesOnly=yes", "-i", identity])
    if port := os.environ.get("CAIRNLY_ACP_SSH_PORT"):
        assert 1 <= int(port) <= 65535, "Invalid SSH port"
        ssh.extend(["-p", port])
    if known_hosts := os.environ.get("CAIRNLY_ACP_SSH_KNOWN_HOSTS"):
        ssh.extend(["-o", f"UserKnownHostsFile={known_hosts}"])
    ssh.append(target)

    # The default deployment needs only ACP and its process helper. Full chat
    # acceptance additionally uses runtime/SDK source with isolated test state.
    sources = [
        *sorted((RUNTIME / "local_runtime/acp").glob("*.py")),
        RUNTIME / "local_runtime/__init__.py",
        RUNTIME / "local_runtime/harness/process_lifecycle.py",
        RUNTIME / "local_runtime/harness/windows_job.py",
        RUNTIME / "tests/harness/test_process_lifecycle.py",
        *(
            RUNTIME / f"tests/acp/{name}"
            for name in (
                "test_acp_client.py",
                "test_cli.py",
                "test_interoperability.py",
                "test_transport_failures.py",
            )
        ),
        *sorted((RUNTIME / "tests/acp/fixtures").glob("*.py")),
        RUNTIME / "tests/acp/fixtures/typescript_agent.mjs",
    ]
    sdk = RUNTIME.parents[1] / "sdk/cairnly_sdk"
    prepared_bundle = None
    if os.environ.get("CAIRNLY_ACP_SSH_FULL_RUNTIME") == "1":
        from runtime_bundle_build import prepare_runtime_bundle

        prepared_bundle = prepare_runtime_bundle(RUNTIME.parents[1] / "data")
        sources.extend(
            source
            for directory in (RUNTIME / "local_runtime", sdk)
            for source in directory.rglob("*")
            if source.is_file()
            and not source.is_symlink()
            and not any(
                part.startswith(".") or part == "__pycache__"
                for part in source.relative_to(directory).parts
            )
            and source.suffix != ".pyc"
            and source.name != "_embedded_release.py"
        )
        sources.extend(
            RUNTIME / name
            for name in (
                "tests/conftest.py",
                "tests/acp/test_chat_flow.py",
                "tests/acp/test_harnesses.py",
            )
        )
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
        for source in dict.fromkeys(sources):
            base = sdk.parent if source.is_relative_to(sdk) else RUNTIME
            bundle.write(source, source.relative_to(base).as_posix())
        if prepared_bundle is not None:
            prefix = "local_runtime/_bundled_data"
            bundle.writestr(f"{prefix}/manifest.json", json.dumps(prepared_bundle.manifest))
            for payload in prepared_bundle.files:
                bundle.write(payload.source, f"{prefix}/{payload.destination}")
        bundle.writestr("pytest.ini", "[pytest]\nasyncio_mode = auto\n")
    deploy = """import io,pathlib,sys,tempfile,zipfile
root=pathlib.Path(tempfile.mkdtemp(prefix='cairnly-acp-ssh-'))
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as bundle:
    assert all((root/name).resolve().is_relative_to(root) for name in bundle.namelist())
    bundle.extractall(root)
(root/"workspace 'quoted'").mkdir()
print(root)
"""
    deployed = subprocess.run(
        [*ssh, shlex.join([python, "-c", deploy])],
        input=archive.getvalue(),
        capture_output=True,
        timeout=30,
    )
    assert deployed.returncode == 0, deployed.stderr.decode(errors="replace")
    root = deployed.stdout.decode().strip()
    assert Path(root).name.startswith("cairnly-acp-ssh-") and "\n" not in root
    peer = Remote(ssh, python, root)
    try:
        provenance = peer.run("-c", "import local_runtime.acp; print(local_runtime.acp.__file__)")
        assert provenance.returncode == 0, provenance.stderr.decode(errors="replace")
        assert provenance.stdout.decode().strip() == f"{root}/local_runtime/acp/__init__.py"
        yield peer
    finally:
        # Clean up only processes still using this unique deployment as their cwd.
        cleanup = peer.run(
            "-c",
            """import json,os,pathlib,psutil,shutil
root=pathlib.Path.cwd()
assert root.name.startswith('cairnly-acp-ssh-')
leaked=[]
for process in psutil.process_iter():
    if process.pid == os.getpid(): continue
    try:
        if pathlib.Path(process.cwd()).is_relative_to(root):
            leaked.append(process)
    except (psutil.Error, OSError): pass
for process in leaked:
    try: process.terminate()
    except psutil.Error: pass
_,alive=psutil.wait_procs(leaked,timeout=3)
for process in alive:
    try: process.kill()
    except psutil.Error: pass
psutil.wait_procs(alive,timeout=3)
shutil.rmtree(root)
print(json.dumps([process.pid for process in leaked]))
""",
        )
        assert cleanup.returncode == 0, cleanup.stderr.decode(errors="replace")
        assert json.loads(cleanup.stdout) == [], "ACP test processes survived their SSH run"


def test_acp_suite_runs_on_the_ssh_host(remote: Remote):
    result = remote.run(
        "-m",
        "pytest",
        "-c",
        f"{remote.root}/pytest.ini",
        "--confcutdir",
        remote.root,
        "tests/acp",
        "tests/harness",
        "-q",
        "--tb=short",
        timeout=300,
    )
    assert result.returncode == 0, (result.stdout + result.stderr).decode(errors="replace")
    assert b"passed" in result.stdout
    print(result.stdout.decode(errors="replace"))


def test_jsonl_output_and_opaque_text_survive_ssh(remote: Remote):
    text = "SSH unicode 雪 and 'quotes' $(touch SHOULD_NOT_EXIST)"
    frames = remote.prompt(text)
    assert [frame["type"] for frame in frames] == [
        "initialized",
        "session_started",
        "session_update",
        "session_update",
        "prompt_completed",
    ]
    assert [
        frame["update"]["content"]["text"] for frame in frames if frame["type"] == "session_update"
    ] == ["Echo: ", text]
    assert frames[-1]["result"]["stopReason"] == "end_turn"
    check = remote.run(
        "-c",
        "from pathlib import Path; "
        "assert not Path(\"workspace 'quoted'/SHOULD_NOT_EXIST\").exists()",
    )
    assert check.returncode == 0, check.stderr.decode(errors="replace")


@pytest.mark.parametrize("choice", [None, "1", "2"])
def test_permission_round_trip_through_ssh(remote: Remote, choice: str | None):
    frames = remote.prompt(
        "permission",
        *(["--permissions", "ask"] if choice else []),
        input=f"{choice}\n".encode() if choice else None,
    )
    request = next(frame for frame in frames if frame["type"] == "permission_request")
    assert [option["optionId"] for option in request["request"]["options"]] == [
        "opaque-allow-42",
        "opaque-deny-77",
    ]
    update = next(frame for frame in frames if frame["type"] == "session_update")
    assert json.loads(update["update"]["content"]["text"])["outcome"] == (
        {"outcome": "cancelled"}
        if choice is None
        else {
            "outcome": "selected",
            "optionId": "opaque-allow-42" if choice == "1" else "opaque-deny-77",
        }
    )
