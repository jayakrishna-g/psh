"""Runtime discovery: which daemon owns this data directory, and its status."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import httpx2
import psutil

from local_runtime.cli import lock_records, probes, processes
from local_runtime.runtime.process_identity import recorded_process_matches
from local_runtime.settings import VARIANT, RuntimeSettings
from local_runtime.version import RUNTIME_API_VERSION, get_runtime_version

REMOTE_BOOTSTRAP_CAPABILITIES = ("remote-up", "stage-auth", "remote-connect")
# Bump when Desktop must replace an installed launcher even if its package
# version and capability names are unchanged.
REMOTE_BOOTSTRAP_PROTOCOL_VERSION = 2


def _live_record(path: Path) -> dict[str, Any] | None:
    record = lock_records._read_lock(path)
    if record is None:
        return None
    pid = record.get("pid")
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return None
    stale = not processes._is_process_alive(pid)
    if not stale and any(key in record for key in ("process_started_at", "process_start_marker", "started_at")):
        try:
            stale = recorded_process_matches(psutil.Process(pid), record) is False
        except psutil.NoSuchProcess:
            stale = True
        except psutil.Error:
            pass
    if stale:
        lock_records._remove_lock(path, expected=record)
        return None
    return record


def _record_covers_owner(record: dict[str, Any], owner: dict[str, Any]) -> bool:
    if record.get("pid") == owner.get("pid"):
        return True
    # A reload supervisor intentionally differs from its serving worker.
    try:
        return (record.get("reload") is True
                and recorded_process_matches(psutil.Process(record["pid"]), record) is True
                and processes._is_descendant_process(owner["pid"], record["pid"]))
    except (KeyError, TypeError, psutil.Error):
        return False


def _launch_record_covers_process(record: dict[str, Any], child_pid: int) -> bool:
    """Recognize an interpreter below a birth-verified launch trampoline."""
    try:
        return (recorded_process_matches(psutil.Process(record["pid"]), record) is True
                and processes._is_descendant_process(child_pid, record["pid"]))
    except (KeyError, TypeError, OSError, psutil.Error):
        return False


def _runtime_discovery(
    settings: RuntimeSettings,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, Path, str]:
    """Resolve the same process evidence for status and stop; health is advisory."""
    from local_runtime.runtime.ownership import StorageOwner

    owner = StorageOwner.discover(settings.resolved_data_dir, settings.db_path)
    owner_path = (owner or {}).get("runtime_lock")
    path = Path(owner_path) if isinstance(owner_path, str) else settings.lock_path
    record = _live_record(path)
    if owner is not None:
        if _complete_storage_owner(settings, owner):
            # The data-scoped descriptor is sufficient even if the versioned
            # compatibility record has disappeared. Credentials are separate.
            connection = lock_records._read_lock(settings.resolved_data_dir / ".runtime-connection.json") or {}
            descriptor = dict(owner)
            if all(connection.get(key) == owner.get(key) for key in
                   ("owner_id", "pid", "process_started_at")):
                descriptor["token"] = connection.get("token")
            elif record and _record_covers_owner(record, owner) and record.get("port") == owner.get("port"):
                descriptor["token"] = record.get("token")
            supervisor = owner.get("supervisor")
            if isinstance(supervisor, dict) and _record_covers_owner({**supervisor, "reload": True}, owner):
                for key in ("pid", "process_started_at", "process_start_marker"):
                    descriptor.pop(key, None)
                descriptor.update(supervisor, reload=True)
            return owner, descriptor, path, "storage_owner"
        if record is None or not _record_covers_owner(record, owner):
            return owner, owner, path, "storage_owner"
        return owner, record, path, "instance"
    if record is not None:
        return None, record, path, "instance"
    launch_path = settings.lock_path.with_suffix(".launch.json")
    launch = _live_record(launch_path)
    if launch and launch.get("pid") != os.getpid():
        # Windows virtualenv/PyApp launchers can remain alive while their child
        # enters serve(). That verified ancestor is our launch, not a competing
        # daemon. Instance records and lifetime storage leases still arbitrate
        # actual writers above and during serving.
        if _launch_record_covers_process(launch, os.getpid()):
            return None, None, path, "absent"
        return None, launch, launch_path, "launch"
    return None, None, path, "absent"


def _complete_storage_owner(settings: RuntimeSettings, owner: dict[str, Any]) -> bool:
    """Schema-aware ownership of this exact store, independent of client/version paths."""
    return (
        type(owner.get("schema_version")) is int and owner["schema_version"] == 1
        and isinstance(owner.get("version"), str) and bool(owner["version"])
        and type(owner.get("api_version")) is int and owner["api_version"] > 0
        and owner.get("variant") == VARIANT.get("variant", "prod")
        and "scope_user_id" in owner and owner["scope_user_id"] == settings.scope_user_id
        and owner.get("data_root") == str(settings.resolved_data_dir.resolve())
        and owner.get("database") == str(settings.db_path.resolve())
    )


def _runtime_status(
    settings: RuntimeSettings, *, include_readiness: bool = False, http_client: httpx2.Client | None = None,
) -> dict[str, Any]:
    owner, lock, lock_path, source = _runtime_discovery(settings)
    payload: dict[str, Any] = {
        "running": False,
        "pid": None,
        "port": None,
        "lock_path": str(lock_path),
        "record_source": source,
        "version": get_runtime_version(),
        "variant": VARIANT.get("variant", "prod"),
        "remote_bootstrap_capabilities": list(REMOTE_BOOTSTRAP_CAPABILITIES),
        "remote_bootstrap_protocol_version": REMOTE_BOOTSTRAP_PROTOCOL_VERSION,
        "api_version": RUNTIME_API_VERSION,
        "healthy": False,
    }

    if owner is not None:
        payload["storage_owner_id"] = owner["owner_id"]
        payload["shared_runtime"] = (not _complete_storage_owner(settings, owner)
                                     and lock_path.resolve() != settings.lock_path.resolve())
        if (
            owner.get("data_root") != str(settings.resolved_data_dir.resolve())
            or owner.get("database") != str(settings.db_path.resolve())
            or ("schema_version" in owner and not _complete_storage_owner(settings, owner))
        ):
            # Overlapping overrides are protected, but are not the same store.
            payload.update(running=True, pid=owner["pid"], storage_conflict=True)
            return payload
    if lock is None:
        return payload

    pid: int = lock["pid"]  # discovery only yields records with a verified pid
    port = lock.get("port")
    version = lock.get("version")
    token = lock.get("token")

    if isinstance(version, str) and version:
        payload["version"] = version
    if owner and _complete_storage_owner(settings, owner):
        payload["variant"] = owner["variant"]
        payload["api_version"] = owner["api_version"]
    if isinstance(token, str) and token:
        payload["token"] = token

    if not isinstance(port, int):
        port = 0

    payload["running"] = True
    payload["pid"] = pid
    payload["port"] = port if port > 0 else None
    from local_runtime.runtime.startup import startup_progress

    payload["startup"] = startup_progress(settings, pid, lock, "waiting_for_process" if port == 0 else "initializing")
    if port == 0:
        return payload

    health = probes._fetch_health(port, client=http_client) if http_client else probes._fetch_health(port)
    if isinstance(health, dict) and health.get("ok") is True:
        if owner is not None and health.get("storage_owner_id") != owner["owner_id"]:
            return payload
        # Verify /health belongs to the lock owner. Reload mode keeps the
        # supervisor in the lock while its descendant worker serves HTTP.
        health_pid = health.get("pid")
        if isinstance(health_pid, int) and health_pid != pid:
            # Reload mode locks the long-lived Uvicorn supervisor PID while
            # /health runs in its replaceable worker. Accept only a verified
            # descendant; unrelated PID mismatches remain stale-lock failures.
            reload_worker = lock.get("reload") is True and processes._is_descendant_process(
                health_pid,
                pid,
            )
            if not reload_worker:
                # A different HTTP PID invalidates this endpoint, not the
                # independently verified identity of the recorded process.
                return payload
        payload["healthy"] = True
        health_version = health.get("version")
        if isinstance(health_version, str) and health_version:
            payload["version"] = health_version
        health_variant = health.get("variant")
        if isinstance(health_variant, str) and health_variant:
            payload["variant"] = health_variant
        health_api_version = health.get("api_version")
        if isinstance(health_api_version, int):
            payload["api_version"] = health_api_version
        if include_readiness:
            ready, failure = (
                probes._fetch_runtime_readiness(port, client=http_client) if http_client else probes._fetch_runtime_readiness(port)
            )
            payload.update(
                ready=ready,
                ready_error=failure,
                gateway_reachable=health.get("gateway_reachable"),
                connectivity=health.get("connectivity"),
            )
            if ready:
                payload["startup"] = {"phase": "ready", "delayed": False}
            else:
                from local_runtime.runtime.startup import STARTUP_EXPECTATIONS

                progress = payload["startup"]
                expected = STARTUP_EXPECTATIONS["waiting_for_ready"]
                payload["startup"] = {**progress, "phase": "waiting_for_ready",
                                      "expected_seconds": expected,
                                      "delayed": progress["elapsed_seconds"] >= expected}

    if include_readiness:
        payload.setdefault("ready", False)

    return payload


def _running_runtime_matches_cli(status: dict[str, Any]) -> bool:
    return (
        status.get("version") == get_runtime_version()
        and status.get("variant") == VARIANT.get("variant", "prod")
        and status.get("api_version") == RUNTIME_API_VERSION
    )
