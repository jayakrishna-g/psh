"""SSH fixture inputs must be validated before contacting a host."""
import io
import json
import subprocess
import zipfile

import pytest

from tests.ssh.environment import SSHEnvironment


@pytest.fixture
def ssh_inputs(monkeypatch):
    monkeypatch.setenv("CAIRNLY_RUN_SSH_E2E", "1")
    monkeypatch.setenv("CAIRNLY_SSH_E2E_TARGET", "fixture@example.invalid")
    monkeypatch.setenv("CAIRNLY_SSH_E2E_IDENTITY", "/synthetic/identity")
    monkeypatch.setenv("CAIRNLY_SSH_E2E_REMOTE_PYTHON", "/synthetic/python")
    monkeypatch.delenv("CAIRNLY_SSH_E2E_PORT", raising=False)


@pytest.mark.parametrize("value", ["0", "65536", "-1", "not-a-port"])
def test_invalid_port_is_rejected_before_ssh(ssh_inputs, monkeypatch, value):
    monkeypatch.setenv("CAIRNLY_SSH_E2E_PORT", value)

    def unexpected(*args, **kwargs):
        pytest.fail("invalid port must not contact a host")

    monkeypatch.setattr(SSHEnvironment, "exec", unexpected)
    with pytest.raises((ValueError, AssertionError)):
        SSHEnvironment()


@pytest.mark.parametrize("value,expected", [(None, 22), ("22345", 22345)])
def test_ssh_uses_default_or_explicit_port(ssh_inputs, monkeypatch, value, expected):
    if value is not None:
        monkeypatch.setenv("CAIRNLY_SSH_E2E_PORT", value)

    class TransportReached(Exception):
        pass

    def inspect_transport(self, *args, **kwargs):
        assert self.port == expected
        if value is None:
            assert "-p" not in self.base, "default CLI fixtures must preserve SSH config aliases"
        else:
            index = self.base.index("-p")
            assert self.base[index + 1] == str(expected)
        assert "StrictHostKeyChecking=yes" in self.base
        raise TransportReached

    monkeypatch.setattr(SSHEnvironment, "exec", inspect_transport)
    with pytest.raises(TransportReached):
        SSHEnvironment()


def test_deployment_carries_current_runtime_sdk_and_resources_not_only_cli(ssh_inputs, monkeypatch):
    class ArchiveInspected(Exception):
        pass

    def inspect_archive(self, command, *, input=None, **kwargs):
        assert isinstance(input, bytes)
        with zipfile.ZipFile(io.BytesIO(input)) as archive:
            names = archive.namelist()
            for required in (
                "source/local_runtime/auth/facade.py",
                "source/local_runtime/main.py",
                "source/local_runtime/llm/provider_presets.json",
                "source/cairnly_runtime/__init__.py",
                "source/cairnly_sdk/client/ws_protocol.py",
                "source/local_runtime/_bundled_data/manifest.json",
            ):
                assert required in names, f"SSH acceptance must exercise current source: {required}"
            assert not any("__pycache__" in name or "/." in name or name.endswith(".pyc") for name in names)
            assert "source/local_runtime/_embedded_release.py" not in names, "do not deploy packaged credentials"
            bundle_root = "source/local_runtime/_bundled_data/"
            manifest = json.loads(archive.read(bundle_root + "manifest.json"))
            for item in manifest["items"]:
                for resource in item["files"]:
                    assert bundle_root + item["path"] + "/" + resource["path"] in names
        raise ArchiveInspected

    monkeypatch.setattr(SSHEnvironment, "exec", inspect_archive)
    with pytest.raises(ArchiveInspected):
        SSHEnvironment()


@pytest.mark.parametrize("stream", ["stdout", "stderr"])
def test_failed_cli_accepts_structured_refusals_on_either_stream(monkeypatch, stream):
    environment = object.__new__(SSHEnvironment)
    payload = {"error": "runtime_stop_target_changed", "message": "No process was stopped"}
    response = subprocess.CompletedProcess("fixture", 3,
                                           stdout=json.dumps(payload).encode() if stream == "stdout" else b"",
                                           stderr=json.dumps(payload).encode() if stream == "stderr" else b"")
    monkeypatch.setattr(environment, "command", lambda *_args: "synthetic command")
    monkeypatch.setattr(environment, "exec", lambda *_args, **_kwargs: response)
    result, refusal = environment.cli("stop", "--force", check=False)
    assert result.returncode == 3 and refusal == payload
