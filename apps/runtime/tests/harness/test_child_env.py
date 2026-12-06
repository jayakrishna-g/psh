"""Agent-shell child-environment isolation.

The harness must scrub the daemon's CAIRNLY_* identity/storage block from the
environment agent shells inherit. Without it, tooling spawned by an agent
resolves CAIRNLY_HOME / CAIRNLY_DATA_DIR / CAIRNLY_RUNTIME_INSTANCE_DIR and silently
attaches to the live runtime install — its data dir, SQLite databases, and
instance locks — contending with the desktop app the user is actually
running. That is the exact failure mode behind the runtime_storage_owned
data-dir hijacks this repo has hit once per worktree.
"""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.harness import backend as backend_module
from local_runtime.harness import bundled_bin
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.child_env import (
    _ALLOWED_CAIRNLY_KEYS,
    RUNTIME_IDENTITY_ENV_KEYS,
    child_shell_env,
)

# A representative identity block, matching runtimeInstanceEnv() in
# runtime-bindings/src/node-runtime/runtime-bootstrap.ts.
DAEMON_IDENTITY_ENV = {
    "CAIRNLY_HOME": "/cairnly-home",
    "CAIRNLY_DATA_DIR": "/cairnly-home",
    "CAIRNLY_RUNTIME_HOME": "/cairnly-home/runtime",
    "CAIRNLY_LOG_DIR": "/cairnly-home/logs",
    "CAIRNLY_RUNTIME_INSTANCE_DIR": "/cairnly-home/runtime/instances/x",
    "CAIRNLY_RUNTIME_LOG_DIR": "/cairnly-home/runtime/instances/x/logs",
    "CAIRNLY_RUNTIME_LOG_ID": "x",
    "CAIRNLY_RUNTIME_VERSION": "26.703.0",
    "CAIRNLY_RUNTIME_INSTANCE": "desktop",
    "CAIRNLY_RUNTIME_CLIENT_ID": "desktop",
    "CAIRNLY_RUNTIME_CLIENT_UID": "uid",
    "CAIRNLY_RUNTIME_CLIENT_UID_HASH": "hash",
    "CAIRNLY_RUNTIME_INSTANCE_ID": "x",
    "CAIRNLY_RUNTIME_PLATFORM_KEY": "darwin-arm64",
    "CAIRNLY_RUNTIME_REGISTRY_RECORD": "/cairnly-home/runtime/registry.json",
    "CAIRNLY_DESKTOP_MCP_URL": "http://127.0.0.1:1/mcp",
    "CAIRNLY_DESKTOP_MCP_TOKEN": "secret-token",
    "CAIRNLY_VARIANT_FILE": "/cairnly-home/variant.json",
    "CAIRNLY_VARIANT": "prod",
    "CAIRNLY_RUNTIME_COMMAND": "cairnly-local-runtime",
    "PYAPP": "/cairnly-home/pyapp",
    "PYAPP_COMMAND_NAME": "cairnly-local-runtime",
    "PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME": "/cairnly-home/pyapp-install",
}

ORDINARY_ENV = {
    "HOME": "/home/tester",
    # The identity block marks this as the packaged image (PYAPP), whose own
    # interpreter dir is stripped from PATH; keep the ordinary PATH free of it.
    "PATH": os.pathsep.join(
        entry
        for entry in os.environ.get("PATH", "").split(os.pathsep)
        if entry and os.path.normpath(entry) != os.path.dirname(sys.executable)
    ),
    "USER": "tester",
    "HTTPS_PROXY": "http://proxy:8080",
    "GITLAB_PRIVATE_TOKEN": "user-token",
    "SOMETHING_ELSE": "kept",
}


def _restore_env(monkeypatch: pytest.MonkeyPatch, snapshot: dict[str, str]) -> None:
    for key in set(os.environ) - set(snapshot):
        monkeypatch.delenv(key, raising=False)
    for key, value in snapshot.items():
        monkeypatch.setenv(key, value)


@pytest.fixture(autouse=True)
def no_bundled_scripts_in_environment_isolation_cases(tmp_path, monkeypatch):
    """These fixtures model a host without wheel scripts; rg has real-shell tests."""
    monkeypatch.setattr(
        bundled_bin, "sys", SimpleNamespace(executable=str(tmp_path / "no-wheel" / "python"))
    )


@pytest.fixture()
def daemon_identity_env(monkeypatch: pytest.MonkeyPatch):
    """Run the test with the daemon's identity block present, ordinary env kept."""
    snapshot = dict(os.environ)
    for key, value in {**DAEMON_IDENTITY_ENV, **ORDINARY_ENV}.items():
        monkeypatch.setenv(key, value)
    yield
    _restore_env(monkeypatch, snapshot)


def test_child_shell_env_strips_identity_block(daemon_identity_env):
    env = child_shell_env()
    for key in DAEMON_IDENTITY_ENV:
        assert key not in env, f"{key} must not leak to agent shells"


def test_child_shell_env_strips_user_site_flag(daemon_identity_env, monkeypatch):
    """The daemon's PYTHONNOUSERSITE=1 must not leak either: a user shell that
    runs ``pip install --user`` tooling would silently see the user site
    disabled, unlike a normal shell on this machine."""
    monkeypatch.setenv("PYTHONNOUSERSITE", "1")
    env = child_shell_env()
    assert "PYTHONNOUSERSITE" not in env


def test_child_shell_env_drops_the_runtime_interpreter_from_path(daemon_identity_env, monkeypatch):
    """PyApp prepends the packaged interpreter's dir to PATH; an agent shell must
    see the user's PATH, or bare ``python``/``pip`` run the runtime's own."""
    bin_dir = os.path.dirname(sys.executable)
    monkeypatch.setenv("PYAPP", "1")
    monkeypatch.setenv("PATH", os.pathsep.join([bin_dir, "/usr/local/bin", "/usr/bin"]))
    assert child_shell_env()["PATH"] == os.pathsep.join(["/usr/local/bin", "/usr/bin"])


def test_child_shell_env_keeps_path_in_a_source_checkout(daemon_identity_env, monkeypatch):
    bin_dir = os.path.dirname(sys.executable)
    monkeypatch.delenv("PYAPP", raising=False)
    monkeypatch.setenv("PATH", os.pathsep.join([bin_dir, "/usr/bin"]))
    assert child_shell_env()["PATH"] == os.pathsep.join([bin_dir, "/usr/bin"])


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell probe")
def test_agent_shell_python_does_not_resolve_to_the_runtime(daemon_identity_env, monkeypatch, tmp_path: Path):
    """End to end through the real spawn shape: ``sh -c`` with ``child_shell_env()``."""
    bin_dir = os.path.dirname(sys.executable)
    user_bin = tmp_path / "user-bin"
    user_bin.mkdir()
    user_python = user_bin / "python3"
    user_python.write_text("#!/bin/sh\necho user-python\n")
    user_python.chmod(0o755)
    monkeypatch.setenv("PYAPP", "1")
    monkeypatch.setenv("PATH", os.pathsep.join([bin_dir, str(user_bin), "/usr/bin", "/bin"]))

    result = subprocess.run(
        SandboxedLocalBackend._shell_cmd("command -v python3"),
        env=child_shell_env(), capture_output=True, text=True, check=True,
    )

    assert result.stdout.strip() == str(user_python)


def test_child_shell_env_preserves_ordinary_env(daemon_identity_env):
    env = child_shell_env()
    for key, value in ORDINARY_ENV.items():
        assert env.get(key) == value, f"{key} must survive the scrub"


def test_child_shell_env_scrubs_unknown_cairnly_keys(daemon_identity_env, monkeypatch):
    """New CAIRNLY_* variables must be isolated by default, not leaked by default."""
    monkeypatch.setenv("CAIRNLY_SOME_FUTURE_VAR", "leak-me")
    env = child_shell_env()
    assert "CAIRNLY_SOME_FUTURE_VAR" not in env


def test_child_shell_env_strips_shell_init_hooks(daemon_identity_env, monkeypatch, tmp_path):
    """Host ``ENV``/``BASH_ENV`` rewrite PATH inside ``sh -c``; they must not leak.

    The hook is a real file here: ``ENV`` only counts as one when it names
    something we would otherwise source, and hard-coding ``/etc/shinit_v2``
    passed or failed on whether the host happened to have it.
    """
    hook = tmp_path / "shinit_v2"
    hook.write_text('export PATH="/opt/toolchain/bin:$PATH"\n')
    monkeypatch.setenv("ENV", str(hook))
    monkeypatch.setenv("BASH_ENV", "/etc/bash.bashrc")
    env = child_shell_env()
    assert "ENV" not in env
    assert "BASH_ENV" not in env


def test_child_shell_env_scrubs_runtime_credential_exchange_vars(daemon_identity_env, monkeypatch):
    """A retired credential shim's exchange vars are ordinary CAIRNLY_* keys and never reach a child."""
    monkeypatch.setenv("CAIRNLY_CREDENTIAL_SHIM_URL", "http://127.0.0.1:1/api/credential-shim/credentials")
    monkeypatch.setenv("CAIRNLY_CREDENTIAL_SHIM_KEY", "rotating-handle")
    env = child_shell_env()
    assert "CAIRNLY_CREDENTIAL_SHIM_URL" not in env
    assert "CAIRNLY_CREDENTIAL_SHIM_KEY" not in env


def test_identity_block_covers_runtime_instance_env_surface():
    """Every key runtimeInstanceEnv() publishes must be in the scrub list.

    Guards against drift: if the desktop adds an identity var, this fails
    until the harness scrub list is extended.
    """
    published = {
        "CAIRNLY_HOME", "CAIRNLY_DATA_DIR", "CAIRNLY_RUNTIME_HOME", "CAIRNLY_RUNTIME_INSTANCE_DIR",
        "CAIRNLY_LOG_DIR", "CAIRNLY_RUNTIME_LOG_DIR", "CAIRNLY_RUNTIME_LOG_ID",
        "CAIRNLY_RUNTIME_VERSION", "CAIRNLY_RUNTIME_INSTANCE", "CAIRNLY_RUNTIME_CLIENT_ID",
        "CAIRNLY_RUNTIME_CLIENT_UID", "CAIRNLY_RUNTIME_CLIENT_UID_HASH",
        "CAIRNLY_RUNTIME_INSTANCE_ID", "CAIRNLY_RUNTIME_PLATFORM_KEY",
        "CAIRNLY_RUNTIME_REGISTRY_RECORD",
    }
    assert published <= set(RUNTIME_IDENTITY_ENV_KEYS)


def test_explicit_base_env_is_scrubbed(daemon_identity_env):
    """Callers passing a constructed base env get the same isolation."""
    env = child_shell_env({**DAEMON_IDENTITY_ENV, **ORDINARY_ENV})
    for key in DAEMON_IDENTITY_ENV:
        assert key not in env
    assert env.get("HOME") == "/home/tester"


@pytest.fixture()
def environment_probe(tmp_path: Path) -> str:
    """Use the actual host shell and Python, including paths with spaces/Unicode."""
    script = tmp_path / "probe shell 环境.py"
    script.write_text(
        "import json, os\n"
        f"identity = {RUNTIME_IDENTITY_ENV_KEYS!r}\n"
        # Any documented exception the scrub deliberately keeps (_ALLOWED_CAIRNLY_KEYS).
        f"allowed = {tuple(sorted(_ALLOWED_CAIRNLY_KEYS))!r}\n"
        f"ordinary = {tuple(ORDINARY_ENV)!r}\n"
        "print(json.dumps({'identity_keys': [k for k in os.environ if (k.startswith('CAIRNLY_') and k not in allowed) or k in identity], "
        "'ordinary': {k: os.getenv(k) for k in ordinary}}))\n",
        encoding="utf-8",
    )
    argv = [sys.executable, str(script)]
    return subprocess.list2cmdline(argv) if sys.platform == "win32" else shlex.join(argv)


@pytest.mark.asyncio
@pytest.mark.parametrize("background", [False, True])
async def test_agent_execute_inherits_scrubbed_env(
    daemon_identity_env, tmp_path: Path, environment_probe: str, background: bool,
):
    """Real child processes started the way the agent's tools start them retain only ordinary env."""
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), allowed_directories=[str(tmp_path)], enable_execute=True)
    try:
        if background:
            handle = await backend.async_execute_background(environment_probe)
            chunks = []
            async with asyncio.timeout(10):
                while True:
                    result = backend.read_background(handle.shell_id)
                    chunks.append(result.stdout)
                    if not result.running:
                        assert result.exit_code == 0
                        break
                    await asyncio.sleep(0.01)
            output = "".join(chunks)
        else:
            result = await backend.async_execute(environment_probe)
            assert result.exit_code == 0, result.output
            output = result.output
        env = json.loads(output)
        assert env["identity_keys"] == []
        for key, value in ORDINARY_ENV.items():
            assert env["ordinary"].get(key) == value, f"{key} must survive the scrub"
        for key, value in DAEMON_IDENTITY_ENV.items():
            assert os.environ[key] == value, f"parent {key} must stay unchanged"
    finally:
        backend.kill_all_background()


def test_sync_execute_is_scrubbed(daemon_identity_env, tmp_path: Path, environment_probe: str):
    """Sync execution uses the same scrubbed child environment on every OS."""
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), allowed_directories=[str(tmp_path)], enable_execute=True)
    result = backend.execute(environment_probe)
    assert result.exit_code == 0, result.output
    env = json.loads(result.output)
    assert env["identity_keys"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("execution", ["foreground", "background", "sync"])
@pytest.mark.parametrize("platform", ["darwin", "win32"], ids=["posix", "windows"])
async def test_spawn_sites_pass_explicit_scrubbed_env(
    daemon_identity_env, tmp_path: Path, monkeypatch, execution: str, platform: str,
):
    """Windows shell text must bypass argv escaping; all children stay isolated."""
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), allowed_directories=[str(tmp_path)], enable_execute=True)
    # Replace only our module's platform reference, not pathlib/asyncio's host OS.
    monkeypatch.setattr(backend_module, "sys", SimpleNamespace(platform=platform), raising=False)
    shell = ("cmd", "/c") if platform == "win32" else ("sh", "-c")
    monkeypatch.setattr(SandboxedLocalBackend, "_shell_cmd", staticmethod(lambda command: [*shell, command]))
    command = 'python -c "print(1+1)"'
    captured = {}

    def capture(*argv, **kwargs):
        captured.update(argv=argv, **kwargs)
        raise RuntimeError("stop-after-capture")

    async def capture_async(*argv, **kwargs):
        return capture(*argv, shell_api=False, **kwargs)

    async def capture_shell(*argv, **kwargs):
        return capture(*argv, shell_api=True, **kwargs)

    # Every command, background ones included, spawns through asyncio.
    monkeypatch.setattr(asyncio, "create_subprocess_exec", capture_async)
    monkeypatch.setattr(asyncio, "create_subprocess_shell", capture_shell)
    if execution == "background":
        with pytest.raises(RuntimeError, match="stop-after-capture"):
            await backend.async_execute_background(command)
    else:
        result = (
            await asyncio.to_thread(backend.execute, command)
            if execution == "sync" else await backend.async_execute(command)
        )
        assert result.exit_code == 1
        assert "stop-after-capture" in result.output
    argv = captured["argv"]

    if platform == "win32":
        assert argv == (command,)
        assert captured["shell_api"] is True
    else:
        assert list(argv) == [*shell, command]
    env = captured.get("env")
    assert isinstance(env, dict), "Both spawn sites must pass env= explicitly"
    assert not any(
        (key.startswith("CAIRNLY_") and key not in _ALLOWED_CAIRNLY_KEYS)
        or key in RUNTIME_IDENTITY_ENV_KEYS
        for key in env
    )
    for key, value in ORDINARY_ENV.items():
        assert env.get(key) == value, f"{key} must survive the scrub"


def test_env_naming_an_application_environment_still_reaches_the_child(tmp_path):
    """``ENV=production`` is not a shell hook and must survive.

    The scrub exists for ``ENV=/etc/shinit_v2`` on CI images. Keying off the
    name alone also took ``ENV`` from everyone who uses it the ordinary way,
    and the child saw it unset with nothing logged.
    """

    base = {"PATH": "/usr/bin:/bin", "HOME": str(tmp_path), "ENV": "production"}
    assert child_shell_env(base)["ENV"] == "production"


def test_bash_env_is_scrubbed_whatever_it_names(tmp_path):
    """``BASH_ENV`` has one meaning, so its presence is enough."""

    base = {"PATH": "/usr/bin:/bin", "HOME": str(tmp_path), "BASH_ENV": "not-a-file"}
    assert "BASH_ENV" not in child_shell_env(base)
