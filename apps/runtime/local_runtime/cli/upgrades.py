"""Finding and replacing older runtimes that a new launcher must upgrade."""

from __future__ import annotations

import os
import re
import time
from contextlib import nullcontext
from pathlib import Path
from typing import Any

import psutil
from filelock import FileLock

from local_runtime.cli import daemon_ops, discovery, lock_records, probes, processes, stopping
from local_runtime.release_versions import release_version_is_older
from local_runtime.runtime.process_identity import recorded_process_matches
from local_runtime.settings import (
    VARIANT,
    RuntimeSettings,
    runtime_install_root,
    runtime_instance_log_id,
)
from local_runtime.version import RUNTIME_API_VERSION, get_runtime_version


def _older_same_channel_release(previous: object, version: str) -> bool:
    pattern = r"\d+\.\d+\.\d+(?:(?:-beta\.|b)\d+)?"
    return (
        isinstance(previous, str)
        and re.fullmatch(pattern, previous) is not None
        and re.fullmatch(pattern, version) is not None
        and ("b" in previous) == ("b" in version)
        and release_version_is_older(previous, version)
    )


def _unrecorded_upgrade_candidates(
    settings: RuntimeSettings, *, owner_pid: int | None = None, deadline: float,
) -> list[tuple[Path, dict[str, Any]]]:
    from local_runtime.runtime.legacy_discovery import (
        LegacyDiscoveryError,
        unrecorded_runtime_processes,
    )

    try:
        candidates = []
        for record in unrecorded_runtime_processes(settings, excluded_pids=() if owner_pid is None else (owner_pid,)):
            pid = record["pid"]
            previous = record.get("version")
            default_ssh = bool(settings.scope_user_id) and not any(os.environ.get(key) for key in (
                "CAIRNLY_RUNTIME_CLIENT_ID", "CAIRNLY_RUNTIME_CLIENT_UID", "CAIRNLY_RUNTIME_INSTANCE",
                "CAIRNLY_RUNTIME_INSTANCE_DIR", "CAIRNLY_RUNTIME_LOG_ID", "CAIRNLY_RUNTIME_INSTANCE_ID",
            )) and not any(record.get(key) for key in (
                "client_id", "client_uid", "instance_name", "runtime_lock", "log_id", "runtime_instance_id",
            ))
            same_desktop = (bool(os.environ.get("CAIRNLY_RUNTIME_CLIENT_UID"))
                            and record.get("client_uid") == os.environ.get("CAIRNLY_RUNTIME_CLIENT_UID")
                            and record.get("client_id") == (os.environ.get("CAIRNLY_RUNTIME_CLIENT_ID") or os.environ.get("CAIRNLY_RUNTIME_INSTANCE")))
            if (not (default_ssh or same_desktop)
                    or record.get("scope_user_id") != settings.scope_user_id
                    or not _older_same_channel_release(previous, get_runtime_version())
                    or record.get("runtime_home") != str(runtime_install_root())
                    or record.get("data_root") != str(settings.resolved_data_dir.resolve())):
                raise LegacyDiscoveryError(pid, "legacy_identity_unverified")
            instance = runtime_instance_log_id(settings.scope_user_id, runtime_version=previous)
            path = runtime_install_root() / "instances" / instance / "runtime.lock"
            if not default_ssh and (record.get("runtime_instance_id") != instance
                                    or record.get("runtime_lock") != str(path.parent)):
                raise LegacyDiscoveryError(pid, "legacy_instance_unverified")
            process = psutil.Process(pid)
            if recorded_process_matches(process, record) is not True:
                raise LegacyDiscoveryError(pid, "process_changed")
            ports = sorted({c.laddr.port for c in process.net_connections(kind="tcp")
                            if c.status == psutil.CONN_LISTEN and c.laddr and c.laddr.ip == "127.0.0.1"})
            verified = None
            for port in ports[:16]:
                if time.monotonic() >= deadline:
                    break
                health = probes._fetch_health(port)
                if (health and health.get("ok") is True and health.get("pid") == pid
                        and health.get("version") == previous
                        and health.get("variant") == VARIANT.get("variant", "prod")
                        and "scope_user_id" in health and health["scope_user_id"] == settings.scope_user_id
                        and health.get("api_version") == RUNTIME_API_VERSION):
                    verified = {**record, "port": port}
                    break
            if verified is None or recorded_process_matches(process, record) is not True:
                raise LegacyDiscoveryError(pid, "legacy_health_unverified")
            if any(existing == path for existing, _ in candidates):
                raise LegacyDiscoveryError(pid, "legacy_owners_conflict")
            candidates.append((path, verified))
        return candidates
    except psutil.NoSuchProcess:
        raise daemon_ops.DaemonCommandError("runtime_upgrade_refused", "The previous Runtime changed during discovery; retry startup.") from None
    except (LegacyDiscoveryError, psutil.Error) as exc:
        raise daemon_ops.DaemonCommandError(
            "runtime_storage_owned",
            "Cairnly could not safely identify or stop the previous Runtime. "
            "Restart your computer, then reopen Cairnly. Your chats are preserved.",
            details={"reason": getattr(exc, "reason", "process_access_denied"),
                     "owner_pid": getattr(exc, "pid", None), "recovery": "restart_computer"},
        ) from exc


def _prepare_runtime_upgrade(settings: RuntimeSettings, *, deadline: float) -> bool:
    """Retire verified older versions of this client before opening its store.

    Instance paths include the version, and pre-lease daemons have no storage
    descriptor. Inspect their launch records before starting a worker; the
    serving worker's legacy-writer check remains the final safety backstop.
    Validate every candidate before stopping any of them.
    """
    candidates: list[tuple[Path, dict[str, Any]]] = []
    legacy_default_candidates: set[Path] = set()
    from local_runtime.runtime.ownership import StorageOwner

    owner = StorageOwner.discover(settings.resolved_data_dir, settings.db_path)
    owner_candidate = _storage_owner_upgrade_candidate(settings, owner, deadline=deadline) if owner else None
    owner_record_before = None
    if owner_candidate:
        owner_record_before = lock_records._read_lock(owner_candidate[0])
        candidates.append(owner_candidate)
    client_uid = os.environ.get("CAIRNLY_RUNTIME_CLIENT_UID")
    client_id = os.environ.get("CAIRNLY_RUNTIME_CLIENT_ID") or os.environ.get("CAIRNLY_RUNTIME_INSTANCE")
    version = get_runtime_version()
    for path in stopping._database_runtime_lock_paths(settings):
        if owner and path.resolve() == Path(str(owner.get("runtime_lock", ""))).resolve() and (
            owner_candidate or discovery._complete_storage_owner(settings, owner)
        ):
            continue
        if path.resolve() == settings.lock_path.resolve():
            continue
        record = lock_records._read_lock(path)
        if not record:
            continue
        pid = record.get("pid")
        if not isinstance(pid, int):
            continue
        if not processes._is_process_alive(pid):
            # Retire dead launch records before a future PID reuse can make
            # them ambiguous. Serialize with that instance's CLI and recheck
            # both publication and liveness before removing anything.
            with FileLock(path.with_suffix(".control.lock"), timeout=max(0, deadline - time.monotonic())):
                if lock_records._read_lock(path) != record:
                    raise daemon_ops.DaemonCommandError(
                        "runtime_upgrade_refused", "The previous Runtime changed during upgrade; retry startup.",
                    )
                if not processes._is_process_alive(pid):
                    lock_records._remove_lock(path, expected=record)
                    continue
        targets_database = stopping._runtime_lock_targets_database(path, settings)
        if targets_database is False:
            continue
        if targets_database is None:
            raise daemon_ops.DaemonCommandError(
                "runtime_storage_owned",
                "A legacy Runtime lock has an unverified process or storage scope. "
                "Startup is blocked until that ownership can be verified.",
                owner_pid=pid, owner_lock=str(path),
                details={"reason": "legacy_identity_unverified"},
            )
        same_client = (
            bool(client_uid)
            and record.get("client_uid") == client_uid
            and record.get("client_id") == client_id
        )
        port = record.get("port")
        health = probes._fetch_health(port) if isinstance(port, int) else None
        default_client = _default_instance_upgrade_matches(settings, path, record, health=health)
        if (
            not (same_client or default_client)
            or ("scope_user_id" in record and record["scope_user_id"] != settings.scope_user_id)
        ):
            raise daemon_ops.DaemonCommandError(
                "runtime_storage_owned",
                "This data directory belongs to another Runtime client. Stop that client before starting this one.",
                owner_pid=pid, owner_lock=str(path),
            )
        previous = record.get("version")
        # This exact pre-lease build shipped in the stable installation with a
        # beta-looking package version. Do not generalize this to channel moves:
        # require the default instance path plus live prod identity and scope.
        shipped_prod_build = (
            default_client
            and record.get("storage_owner_protocol") is None
            and previous == "26.703.0-beta.626060526"
            and re.fullmatch(r"\d+\.\d+\.\d+", version) is not None
            and VARIANT.get("variant", "prod") == "prod"
            and _legacy_default_health_matches(settings, record, health)
            and release_version_is_older(previous, version)
        )
        if not (_older_same_channel_release(previous, version) or shipped_prod_build):
            raise daemon_ops.DaemonCommandError(
                "runtime_upgrade_refused",
                "Another Runtime version owns this client's data. Automatic replacement requires a verified older release in the same channel.",
                owner_pid=pid, owner_lock=str(path), running_version=previous,
            )
        if health and health.get("pid") == pid and (
            health.get("version") != previous or health.get("variant") != VARIANT.get("variant", "prod")
        ):
            raise daemon_ops.DaemonCommandError(
                "runtime_upgrade_refused", "The previous Runtime no longer matches its launch record.",
                owner_pid=pid, owner_lock=str(path),
            )
        if default_client and ("db_path" not in record or "scope_user_id" not in record or shipped_prod_build):
            legacy_default_candidates.add(path)
        candidates.append((path, record))

    unrecorded = _unrecorded_upgrade_candidates(
        settings, owner_pid=owner.get("pid") if owner else None, deadline=deadline,
    )
    # Discovery observed no usable record. A record published while probing
    # health belongs to a new observation, not permission to stop that process.
    unrecorded_before = dict.fromkeys(path for path, _ in unrecorded)
    if any(lock_records._read_lock(path) is not None for path in unrecorded_before):
        raise daemon_ops.DaemonCommandError(
            "runtime_upgrade_refused", "The previous Runtime changed during discovery; retry startup.",
        )
    candidates.extend(unrecorded)

    if candidates:
        owner_now = StorageOwner.discover(settings.resolved_data_dir, settings.db_path)
        allowed_locks = {str(settings.lock_path.resolve()), *(str(path.resolve()) for path, _ in candidates)}
        if owner_now and (
            owner_now.get("data_root") != str(settings.resolved_data_dir.resolve())
            or owner_now.get("database") != str(settings.db_path.resolve())
            or owner_now.get("runtime_lock") not in allowed_locks
        ):
            raise daemon_ops.DaemonCommandError(
                "runtime_storage_owned", "Another Runtime owns this data directory; upgrade cannot take over its storage.",
            )

    for path, record in candidates:
        # The current instance lock is already held by the caller. Older
        # clients do not take the data-scoped lock, so also lock their instance
        # during handover without reacquiring our own non-reentrant object.
        guard = (nullcontext() if path.resolve() == settings.lock_path.resolve() else
                 FileLock(path.with_suffix(".control.lock"), timeout=max(0, deadline - time.monotonic())))
        with guard:
            descriptor_candidate = owner_candidate is not None and path == owner_candidate[0]
            expected = (unrecorded_before[path] if path in unrecorded_before else
                        owner_record_before if descriptor_candidate else record)
            if lock_records._read_lock(path) != expected or (descriptor_candidate and
                StorageOwner.discover(settings.resolved_data_dir, settings.db_path) != owner):
                raise daemon_ops.DaemonCommandError(
                    "runtime_upgrade_refused", "The previous Runtime changed during upgrade; retry startup.",
                )
            if path in legacy_default_candidates and processes._is_process_alive(record["pid"]):
                health = probes._fetch_health(record["port"])
                if not _legacy_default_health_matches(settings, record, health):
                    raise daemon_ops.DaemonCommandError(
                        "runtime_upgrade_refused", "The previous Runtime identity changed; its shutdown was refused.",
                        owner_pid=record["pid"], owner_lock=str(path),
                    )
            try:
                stopped = stopping._stop_existing(path, record=record)
            except daemon_ops.DaemonCommandError as exc:
                if path not in unrecorded_before or exc.payload.get("details", {}).get("force_stop_target"):
                    raise
                stopped = False
            if not stopped:
                if path not in unrecorded_before:
                    raise daemon_ops.DaemonCommandError(
                        "runtime_stop_failed", "Could not stop the previous Runtime safely.",
                        owner_pid=record["pid"], owner_lock=str(path),
                        details={"reason": "process_survived", **stopping._verified_force_stop_target(record)},
                    )
                raise daemon_ops.DaemonCommandError(
                    "runtime_stop_failed",
                    "Cairnly could not safely stop the previous Runtime. Restart your computer, "
                    "then reopen Cairnly. Your chats are preserved.",
                    owner_pid=record["pid"], owner_lock=str(path),
                    details={"reason": "legacy_stop_failed", "recovery": "restart_computer",
                             **stopping._verified_force_stop_target(record)},
                )
            if descriptor_candidate:
                # Never chase a replacement that acquired ownership while the
                # old process was shutting down, or launch over an unknown lock.
                if (StorageOwner.discover(settings.resolved_data_dir, settings.db_path) is not None
                        or not StorageOwner.storage_available(settings.resolved_data_dir, settings.db_path)):
                    raise daemon_ops.DaemonCommandError(
                        "runtime_stop_failed", "Runtime storage is still owned after upgrade shutdown; retry after the owner exits.",
                        details={"reason": "storage_still_owned"},
                    )
                # The descriptor used for signalling is not the compatibility
                # record. Remove only the generation inspected before stop.
                if expected is not None:
                    lock_records._remove_lock(path, expected=expected)
    return bool(candidates)


def _storage_owner_upgrade_candidate(
    settings: RuntimeSettings, owner: dict[str, Any], *, deadline: float,
) -> tuple[Path, dict[str, Any]] | None:
    """Bridge complete descriptors and shipped owners with missing instance records."""
    if "schema_version" in owner and not discovery._complete_storage_owner(settings, owner):
        raise daemon_ops.DaemonCommandError(
            "runtime_storage_owned", "The storage owner's scope or protocol cannot be verified; no process was stopped.",
        )
    path_value = owner.get("runtime_lock")
    if not isinstance(path_value, str) or not path_value:
        return None
    path = Path(path_value)
    record = discovery._live_record(path)
    if record and not discovery._record_covers_owner(record, owner):
        raise daemon_ops.DaemonCommandError("runtime_storage_owned", "Runtime ownership records disagree; no process was stopped.")
    if discovery._complete_storage_owner(settings, owner):
        candidate = discovery._runtime_discovery(settings)[1]
        if candidate is None or candidate.get("owner_id") != owner.get("owner_id"):
            raise daemon_ops.DaemonCommandError("runtime_upgrade_refused", "Runtime ownership changed; retry startup.")
        previous = owner["version"]
        if previous == get_runtime_version():
            return None
    else:
        # Existing instance records keep their established compatibility path.
        if record or path.resolve() == settings.lock_path.resolve():
            return None
        if ("schema_version" in owner
                or owner.get("data_root") != str(settings.resolved_data_dir.resolve())
                or owner.get("database") != str(settings.db_path.resolve())):
            raise daemon_ops.DaemonCommandError("runtime_storage_owned", "The storage owner's scope or protocol cannot be verified; no process was stopped.")
        candidate = _legacy_owner_endpoint(owner, deadline=deadline)
        previous = (candidate or {}).get("version")
        instances = runtime_install_root() / "instances"
        if (not candidate or not isinstance(previous, str)
                or candidate.get("variant") != VARIANT.get("variant", "prod")
                or "scope_user_id" not in candidate or candidate["scope_user_id"] != settings.scope_user_id
                or settings.lock_path.resolve() != (instances / runtime_instance_log_id(settings.scope_user_id) / "runtime.lock").resolve()
                or path.resolve() != (instances / runtime_instance_log_id(settings.scope_user_id, runtime_version=previous) / "runtime.lock").resolve()):
            raise daemon_ops.DaemonCommandError(
                "runtime_storage_owned", "A running Runtime owns this data, but its missing instance record prevents verified upgrade. No process was stopped.",
                details={"reason": "legacy_owner_unverified", "owner_pid": owner.get("pid")},
            )
    if not _older_same_channel_release(previous, get_runtime_version()):
        raise daemon_ops.DaemonCommandError("runtime_upgrade_refused", "The storage owner is not a verified older Runtime in the same channel; update Cairnly before replacing it.")
    port = candidate.get("port")
    health = probes._fetch_health(port) if type(port) is int else None
    if health and (health.get("pid") != owner.get("pid") or health.get("storage_owner_id") != owner.get("owner_id")
                   or health.get("version") != previous or health.get("variant") != VARIANT.get("variant", "prod")):
        raise daemon_ops.DaemonCommandError("runtime_upgrade_refused", "The serving Runtime no longer matches its storage owner; retry startup.")
    return path, candidate


def _legacy_owner_endpoint(owner: dict[str, Any], *, deadline: float) -> dict[str, Any] | None:
    """Use only this verified process's listeners; never scan arbitrary local ports."""
    try:
        process = psutil.Process(owner["pid"])
        if recorded_process_matches(process, owner) is not True:
            return None
        ports = sorted({connection.laddr.port for connection in process.net_connections(kind="tcp")
                        if connection.status == psutil.CONN_LISTEN and connection.laddr
                        and connection.laddr.ip == "127.0.0.1"})
        for port in ports[:16]:
            if time.monotonic() >= deadline:
                return None
            health = probes._fetch_health(port)
            if (health and health.get("ok") is True and health.get("pid") == process.pid
                    and health.get("storage_owner_id") == owner.get("owner_id")
                    and recorded_process_matches(process, owner) is True):
                return {**owner, "version": health.get("version"), "variant": health.get("variant"),
                        "port": port, **({"scope_user_id": health["scope_user_id"]} if "scope_user_id" in health else {})}
    except (KeyError, TypeError, ValueError, psutil.Error):
        pass
    return None


def _legacy_default_health_matches(
    settings: RuntimeSettings, record: dict[str, Any], health: dict[str, Any] | None,
) -> bool:
    matches = bool(
        health and health.get("ok") is True
        and type(health.get("pid")) is int and health["pid"] == record.get("pid")
        and health.get("version") == record.get("version")
        and health.get("variant") == VARIANT.get("variant", "prod")
        and settings.scope_user_id and health.get("scope_user_id") == settings.scope_user_id
    )
    if not matches:
        return False
    try:
        process = psutil.Process(record["pid"])
        # Scope alone cannot establish the database when old launchers permit
        # DB_PATH overrides. Confirm this process actually has our store open.
        return (
            recorded_process_matches(process, record) is not False
            and any(Path(item.path).resolve() == settings.db_path.resolve() for item in process.open_files())
            and recorded_process_matches(process, record) is not False
        )
    except (OSError, psutil.Error):
        return False


def _default_instance_upgrade_matches(
    settings: RuntimeSettings, path: Path, record: dict[str, Any], *,
    health: dict[str, Any] | None = None,
) -> bool:
    """Recognize shipped SSH/default instances without weakening client isolation.

    Their records omit client IDs, but the versioned instance fingerprint,
    explicit scope and database identify the predecessor. Shipped pre-lease
    records can omit scope/database: matching live health supplies their scope,
    only under the exact version/platform/user instance path. Conflicting fields
    never fall back to health. Missing IDs alone do not authorize takeover.
    """
    if any(os.environ.get(key) for key in (
        "CAIRNLY_RUNTIME_CLIENT_ID", "CAIRNLY_RUNTIME_CLIENT_UID", "CAIRNLY_RUNTIME_INSTANCE",
        "CAIRNLY_RUNTIME_INSTANCE_DIR", "CAIRNLY_RUNTIME_LOG_ID", "CAIRNLY_RUNTIME_INSTANCE_ID",
    )):
        return False
    if record.get("client_id") or record.get("client_uid"):
        return False
    previous = record.get("version")
    if (
        not isinstance(previous, str)
        or not settings.scope_user_id
        or ("scope_user_id" in record and record["scope_user_id"] != settings.scope_user_id)
        or record.get("storage_owner_protocol") not in (None, 1)
        or ("db_path" in record and record["db_path"] != str(settings.db_path.resolve()))
    ):
        return False
    if "scope_user_id" not in record or "db_path" not in record:
        if record.get("storage_owner_protocol") is not None or not _legacy_default_health_matches(settings, record, health):
            return False
    instances = runtime_install_root() / "instances"
    current_lock = instances / runtime_instance_log_id(settings.scope_user_id) / "runtime.lock"
    previous_lock = instances / runtime_instance_log_id(settings.scope_user_id, runtime_version=previous) / "runtime.lock"
    return settings.lock_path.resolve() == current_lock.resolve() and path.resolve() == previous_lock.resolve()
