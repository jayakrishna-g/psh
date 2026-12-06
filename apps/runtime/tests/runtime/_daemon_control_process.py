"""Exercise cli.main with isolated paths and loopback-only service settings."""

from __future__ import annotations

import os
import sys
from pathlib import Path

from local_runtime import cli
from local_runtime.settings import RuntimeSettings


def _cli_modules() -> list[object]:
    # The CLI is a package split by concern; the shipped releases this fixture
    # also drives keep the whole CLI in one ``cli.py``.
    return [
        module for name, module in list(sys.modules.items())
        if name == "local_runtime.cli" or name.startswith("local_runtime.cli.")
    ]


def get_cli(name: str) -> object:
    """Return ``name`` from the CLI module that defines it."""
    found = [module for module in _cli_modules() if hasattr(module, name)]
    owners = [module for module in found if getattr(getattr(module, name), "__module__", None) == module.__name__]
    return getattr((owners or found)[0], name)


def set_cli(name: str, value: object) -> None:
    """Replace ``name`` in every CLI module that looks it up."""
    for module in _cli_modules():
        if hasattr(module, name):
            setattr(module, name, value)


def isolated_settings(**kwargs: object) -> RuntimeSettings:
    root = Path(os.environ["DAEMON_CONTROL_TEST_ROOT"]).resolve()
    scope: str | None = str(kwargs.get("scope_user_id") or "control-user")
    if os.environ.get("DAEMON_TEST_UNSCOPED") == "1":
        assert kwargs.get("scope_user_id") is None
        scope = None
    data = root / "data" / scope if scope else root / "data"
    settings = RuntimeSettings(
        _env_file=None,
        dev_mode=True,
        scope_user_id=scope,
        default_cwd=root,
        db_path=data / "cairnly.db",
        auth_path=data / "auth.json",
        api_gateway_url=os.environ.get("DAEMON_TEST_GATEWAY_URL", "http://127.0.0.1:1"),
        registry_url="http://127.0.0.1:1",
        supabase_url=os.environ.get("DAEMON_TEST_AUTH_URL", "http://127.0.0.1:1"),
        supabase_anon_key="daemon-test-anon-key",
        internet_probe_url=os.environ.get("DAEMON_TEST_INTERNET_URL", "http://127.0.0.1:1"),
        web_client_bff_url="http://127.0.0.1:1",
    )
    assert settings.resolved_data_dir.resolve().is_relative_to(root)
    assert settings.lock_path.resolve().is_relative_to(root)
    assert settings.runtime_log_path.resolve().is_relative_to(root)
    return settings


def configure_process():
    if init_gate := os.environ.get("DAEMON_TEST_INIT_GATE"):
        import asyncio

        from local_runtime import main
        from local_runtime.runtime.startup import STARTUP_EXPECTATIONS

        STARTUP_EXPECTATIONS["migrating"] = 0.2
        original_init_db = main.init_db

        async def held_init(*args, **kwargs):
            Path(init_gate + ".waiting").write_text(str(os.getpid()))
            while not Path(init_gate).exists():
                await asyncio.sleep(0.05)
            if os.environ.get("DAEMON_TEST_FAIL_INIT") == "1" and not Path(init_gate + ".repaired").exists():
                raise RuntimeError("Injected initialization failure")
            return await original_init_db(*args, **kwargs)

        main.init_db = held_init

    if test_version := os.environ.get("DAEMON_TEST_VERSION"):
        from local_runtime import version

        version.get_runtime_version = lambda: test_version
        set_cli("get_runtime_version", lambda: test_version)
    if os.environ.get("DAEMON_TEST_PRE_LEASE") == "1":
        import json

        from local_runtime.runtime.ownership import StorageOwner

        # Model the prior release's launch record and lack of storage leases;
        # serving, shutdown, database initialization and CLI calls remain real.
        write_lock = get_cli("_write_lock")

        def write_legacy_lock(path, *args, **kwargs):
            write_lock(path, *args, **kwargs)
            if path.name.endswith(".launch.json"):
                # The harness uses today's controller to start the modeled old
                # worker. Preserve its birth-verified redirector receipt; only
                # the serving record models the shipped pre-lease format.
                return
            record = json.loads(path.read_text())
            # Exact fields written by v26.710.0-beta.3, not today's record
            # with only the lease fields removed.
            stable_fields = {"scope_user_id", "db_path", "runtime_instance_id", "platform_key", "pyapp_launcher"} if os.environ.get("DAEMON_TEST_STABLE_RECORD") == "1" else set()
            record = {key: value for key, value in record.items() if key in stable_fields | {
                "pid", "port", "started_at", "version", "client_id", "client_uid",
                "client_uid_hash", "client_profile", "runtime_instance", "platform",
                "pyapp", "token",
            }}
            path.write_text(json.dumps(record))

        set_cli("_write_lock", write_legacy_lock)
        StorageOwner.acquire = lambda self: self
    if os.environ.get("DAEMON_TEST_LEGACY_DESCRIPTOR") == "1":
        import json

        from local_runtime.runtime.ownership import StorageOwner

        acquire = StorageOwner.acquire

        def acquire_legacy_descriptor(self):
            result = acquire(self)
            for path in self.descriptor_paths:
                record = json.loads(path.read_text())
                path.write_text(json.dumps({k: v for k, v in record.items() if k in {
                    "owner_id", "pid", "process_started_at", "process_start_marker",
                    "data_root", "database", "runtime_lock",
                }}))
            self.connection_path.unlink(missing_ok=True)
            return result

        StorageOwner.acquire = acquire_legacy_descriptor
    # Inject the stuck writer only in the daemon. Control commands must keep
    # production CLI imports; loading the server here can consume the Stop
    # deadline before the controller has even sent its shutdown request.
    if "serve" in sys.argv and (stuck_close := os.environ.get("DAEMON_TEST_STUCK_SHUTDOWN")):
        import asyncio

        from local_runtime.event_bus.core import RuntimeEventBus
        from cairnly_sdk.client.socketio import CairnlySocketIOServer

        async def blocked_close(self):
            marker = Path(os.environ["DAEMON_CONTROL_TEST_ROOT"]) / "shutdown-blocked"
            marker.write_text(stuck_close)
            while True:
                try:
                    await asyncio.sleep(60)
                except asyncio.CancelledError:
                    # Model a writer that ignores cancellation. The storage
                    # lease must outlive it, and the CLI must stop the process.
                    pass

        target = {"event_bus": RuntimeEventBus, "socketio": CairnlySocketIOServer}[stuck_close]
        target.close = blocked_close
    # Re-enter this bootstrap in the real detached worker too. Every command,
    # process transition and HTTP probe still uses the production controller.
    set_cli("RuntimeSettings", isolated_settings)
    set_cli("_runtime_command_args", lambda **_kwargs: [sys.executable, str(Path(__file__).resolve())])
    if os.environ.get("DAEMON_TEST_START_GATE"):
        ensure = get_cli("_ensure_runtime")

        def ensure_with_short_foreground(*args, **kwargs):
            return ensure(*args, **kwargs, foreground_timeout_seconds=0.2)

        set_cli("_ensure_runtime", ensure_with_short_foreground)


if __name__ == "__main__":
    configure_process()
    if "serve" in sys.argv and (gate := os.environ.get("DAEMON_TEST_START_GATE")):
        import time

        Path(gate + ".waiting").write_text(str(os.getpid()))
        while not Path(gate).exists():
            time.sleep(0.05)
    if "serve" in sys.argv and os.environ.get("DAEMON_TEST_EXIT_BEFORE_START") == "1":
        sys.exit(3)
    cli.main()
