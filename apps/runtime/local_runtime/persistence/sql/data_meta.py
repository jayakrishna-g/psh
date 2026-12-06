"""Data-directory compatibility metadata."""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.release_versions import release_version_is_older, release_version_key
from local_runtime.version import get_runtime_version

DATA_META_SCHEMA_VERSION = 2
DATA_COMPATIBILITY_MINIMUM_RUNTIME_VERSION = "26.515.0"


class RuntimeTooOldForDataError(RuntimeError):
    def __init__(self, *, current_version: str, minimum_runtime_version: str, path: Path) -> None:
        super().__init__(f"runtime {current_version} is older than data minimum {minimum_runtime_version}")
        self.current_version = current_version
        self.minimum_runtime_version = minimum_runtime_version
        self.path = path

    def envelope(self) -> dict[str, object]:
        return {
            "code": "runtime_too_old_for_data",
            "message": "This data directory requires a newer Cairnly runtime.",
            "details": {
                "runtime_version": self.current_version,
                "minimum_runtime_version": self.minimum_runtime_version,
                "data_meta_path": str(self.path),
            },
        }


@dataclass(frozen=True)
class DataMeta:
    schema_version: int
    minimum_runtime_version: str
    last_migrated_by_runtime: str
    updated_at: str

    def model_dump(self) -> dict[str, object]:
        return {
            "schema_version": self.schema_version,
            "minimum_runtime_version": self.minimum_runtime_version,
            "last_migrated_by_runtime": self.last_migrated_by_runtime,
            "updated_at": self.updated_at,
        }


def meta_path_for_db(db_path: Path) -> Path:
    return db_path.parent / "data-meta.json"


def _version_key(value: str) -> tuple[int, ...]:
    return release_version_key(value)


def _is_older(left: str, right: str) -> bool:
    return release_version_is_older(left, right)


def _effective_minimum_runtime_version(meta: DataMeta) -> str:
    if meta.schema_version >= DATA_META_SCHEMA_VERSION:
        return meta.minimum_runtime_version
    # Schema v1 recorded the newest runtime that touched the DB, which made
    # compatible downgrades look unsafe. Treat it as a legacy over-strict floor.
    return DATA_COMPATIBILITY_MINIMUM_RUNTIME_VERSION


def read_data_meta(db_path: Path) -> DataMeta | None:
    path = meta_path_for_db(db_path)
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, OSError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    minimum = payload.get("minimum_runtime_version")
    migrated_by = payload.get("last_migrated_by_runtime")
    updated_at = payload.get("updated_at")
    if not isinstance(minimum, str) or not isinstance(migrated_by, str) or not isinstance(updated_at, str):
        return None
    return DataMeta(
        schema_version=int(payload.get("schema_version") or 1),
        minimum_runtime_version=minimum,
        last_migrated_by_runtime=migrated_by,
        updated_at=updated_at,
    )


def assert_runtime_can_open_data(db_path: Path, *, runtime_version: str | None = None) -> None:
    version = runtime_version or get_runtime_version()
    meta = read_data_meta(db_path)
    minimum = _effective_minimum_runtime_version(meta) if meta else None
    if minimum and _is_older(version, minimum):
        raise RuntimeTooOldForDataError(
            current_version=version,
            minimum_runtime_version=minimum,
            path=meta_path_for_db(db_path),
        )


def write_data_meta(
    db_path: Path,
    *,
    minimum_runtime_version: str | None = None,
    runtime_version: str | None = None,
) -> DataMeta:
    version = runtime_version or get_runtime_version()
    previous = read_data_meta(db_path)
    if minimum_runtime_version is not None:
        minimum_candidates = [minimum_runtime_version]
        if previous and previous.schema_version >= DATA_META_SCHEMA_VERSION:
            minimum_candidates.append(previous.minimum_runtime_version)
        minimum = max(minimum_candidates, key=_version_key)
    elif previous and previous.schema_version >= DATA_META_SCHEMA_VERSION:
        minimum = previous.minimum_runtime_version
    else:
        minimum = DATA_COMPATIBILITY_MINIMUM_RUNTIME_VERSION
    meta = DataMeta(
        schema_version=DATA_META_SCHEMA_VERSION,
        minimum_runtime_version=minimum,
        last_migrated_by_runtime=version,
        updated_at=datetime.now(UTC).isoformat(),
    )
    path = meta_path_for_db(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(meta.model_dump(), indent=2, sort_keys=True) + "\n", encoding="utf-8")
    atomic_replace(tmp, path)
    return meta
