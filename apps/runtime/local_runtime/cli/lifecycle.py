"""``ensure``: discover, reuse, replace, start, and wait for the runtime."""

from __future__ import annotations

import subprocess
import time
from typing import Any

from local_runtime.cli import daemon_ops, discovery, launching, probes, stopping, upgrades
from local_runtime.settings import VARIANT, RuntimeSettings
from local_runtime.version import RUNTIME_API_VERSION, get_runtime_version


def _ensure_runtime(
    settings: RuntimeSettings,
    *,
    restart: bool = False,
    reload: bool = False,
    timeout_seconds: float = 480,
    expected_version: str | None = None,
    expected_variant: str | None = None,
    allow_pending: bool = False,
    foreground_timeout_seconds: float = 10,
) -> dict[str, Any]:
    """Own the complete discover/reuse/replace/start/ready transition.

    The control lock serializes CLI operations for one data directory. The worker's
    storage lease also arbitrates direct serve calls and older clients. A slow or failed
    probe never authorizes killing a live process; only an explicit restart or
    a verified incompatible daemon does.
    """
    if expected_version and expected_version != get_runtime_version():
        raise daemon_ops.DaemonCommandError("runtime_launcher_mismatch", "Runtime launcher version does not match the client.")
    if expected_variant and expected_variant != VARIANT.get("variant", "prod"):
        raise daemon_ops.DaemonCommandError("runtime_launcher_mismatch", "Runtime launcher variant does not match the client.")
    if reload and not settings.dev_mode:
        raise daemon_ops.DaemonCommandError("runtime_reload_unsupported", "--reload requires the dev variant.")
    deadline = time.monotonic() + timeout_seconds
    foreground_deadline = min(deadline, time.monotonic() + foreground_timeout_seconds)

    def require_startup_time() -> None:
        if time.monotonic() >= deadline:
            raise daemon_ops.DaemonCommandError("runtime_start_timeout", "Runtime startup exceeded its deadline.")

    def launch_when_available() -> subprocess.Popen:
        from local_runtime.runtime.ownership import StorageOwner

        require_startup_time()
        if not StorageOwner.storage_available(settings.resolved_data_dir, settings.db_path):
            raise daemon_ops.DaemonCommandError(
                "runtime_storage_owned",
                "Runtime storage is locked but its owner could not be verified. No replacement was started.",
            )
        # This probe avoids a known conflict; the serving process must still
        # acquire the lifetime leases to win any race after this observation.
        return launching._launch_runtime(settings, reload=reload)

    def identity_mismatch(current: dict[str, Any]) -> daemon_ops.DaemonCommandError:
        return daemon_ops.DaemonCommandError(
            "runtime_identity_mismatch", "The serving Runtime does not match this launcher.",
            pid=current.get("pid"), port=current.get("port"),
            running_version=current.get("version"), required_version=get_runtime_version(),
            running_variant=current.get("variant"), required_variant=VARIANT.get("variant", "prod"),
        )

    with daemon_ops._daemon_operation_lock(settings, timeout_seconds):
        upgraded = upgrades._prepare_runtime_upgrade(settings, deadline=deadline)
        current = discovery._runtime_status(settings)
        daemon_ops._assert_configured_owner(current)
        incompatible = current.get("healthy") and not discovery._running_runtime_matches_cli(current)
        if incompatible and not restart:
            # A current-instance record can also point at an incompatible
            # worker. Automatic replacement must never become a downgrade or
            # cross-channel takeover. Explicit restart still verifies ownership.
            version = get_runtime_version()
            api_version = current.get("api_version")
            older_api = current.get("version") == version and type(api_version) is int and 0 < api_version < RUNTIME_API_VERSION
            if current.get("variant") != VARIANT.get("variant", "prod") or not (
                upgrades._older_same_channel_release(current.get("version"), version) or older_api
            ):
                raise identity_mismatch(current)
        if restart or incompatible or (upgraded and current.get("running")):
            require_startup_time()
            if not stopping._stop_configured_runtime(settings):
                raise daemon_ops.DaemonCommandError("runtime_stop_failed", "Could not stop the configured Runtime safely.")
            current = discovery._runtime_status(settings)
            daemon_ops._assert_configured_owner(current)
            if current.get("running"):
                raise daemon_ops.DaemonCommandError("runtime_stop_failed", "Runtime is still running after stop.")

        child = None
        reused = bool(current.get("running"))
        if not reused:
            require_startup_time()
            child = launch_when_available()
        failure = None
        while True:
            current = discovery._runtime_status(settings)
            daemon_ops._assert_configured_owner(current)
            if reused and child is None and not current.get("running"):
                # A reused worker (or temporary storage owner) can disappear
                # while readiness is pending. The control lock still belongs
                # to us; launch once after absence is proven, never on a mere
                # failed health probe of a live process.
                require_startup_time()
                child = launch_when_available()
                reused = False
                failure = None
                continue
            if current.get("running") and current.get("healthy"):
                if not discovery._running_runtime_matches_cli(current):
                    raise identity_mismatch(current)
                token = current.get("token")
                if not isinstance(token, str) or not token:
                    raise daemon_ops.DaemonCommandError(
                        "transport_auth_required", "The running Runtime's transport credentials are unavailable. "
                        "Restart it explicitly before connecting.",
                        pid=current.get("pid"), port=current.get("port"),
                    )
                ready, failure = probes._fetch_runtime_readiness(current["port"])
                if ready:
                    # A replacement may have won during the readiness request.
                    confirmed = discovery._runtime_status(settings)
                    daemon_ops._assert_configured_owner(confirmed)
                    if (
                        confirmed.get("healthy")
                        and discovery._running_runtime_matches_cli(confirmed)
                        and all(confirmed.get(key) == current.get(key) for key in ("pid", "port", "storage_owner_id", "token"))
                    ):
                        return {**confirmed, "ok": True, "ready": True, "already_running": reused}
                if failure and failure.get("retryable") is not True:
                    if (
                        reused and child is None
                        and failure.get("error") == "runtime_storage_initialization_failed"
                        and isinstance(failure.get("details"), dict)
                        and failure["details"].get("cause_code") == "runtime_storage_owned"
                    ):
                        from local_runtime.runtime.ownership import (
                            StorageOwnedError,
                            assert_no_legacy_writer,
                        )

                        try:
                            assert_no_legacy_writer(settings)
                        except StorageOwnedError:
                            pass
                        else:
                            # This worker never opened its stores. Retry once
                            # after its specific legacy blocker has disappeared.
                            require_startup_time()
                            if not stopping._stop_configured_runtime(settings):
                                raise daemon_ops.DaemonCommandError("runtime_stop_failed", "Could not stop the failed Runtime safely.")
                            stopped = discovery._runtime_status(settings)
                            daemon_ops._assert_configured_owner(stopped)
                            if stopped.get("running"):
                                raise daemon_ops.DaemonCommandError("runtime_stop_failed", "Failed Runtime is still running after stop.")
                            require_startup_time()
                            child = launch_when_available()
                            reused = False
                            continue
                    error = daemon_ops.DaemonCommandError(str(failure["error"]), str(failure["message"]))
                    error.payload = failure
                    raise error
            if child is not None and child.poll() is not None and not current.get("running"):
                raise daemon_ops.DaemonCommandError("runtime_start_failed", "Runtime exited before becoming ready.")
            if allow_pending and current.get("running") and time.monotonic() >= foreground_deadline:
                return {**current, "ok": True, "ready": False, "pending": True,
                        "already_running": reused}
            if time.monotonic() >= deadline:
                if failure:
                    error = daemon_ops.DaemonCommandError(str(failure["error"]), str(failure["message"]))
                    error.payload = failure
                    raise error
                raise daemon_ops.DaemonCommandError("runtime_start_timeout", "Runtime did not become ready before the startup deadline.")
            time.sleep(0.2)
