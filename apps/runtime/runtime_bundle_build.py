"""Validation and staging helpers for runtime-bundled root data."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

_SCHEMA_VERSION = 1
_ALLOWED_KINDS = {"skill", "workspace_template"}
_ID_PATTERN = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


@dataclass(frozen=True)
class RuntimeBundleFile:
    source: Path
    destination: str


@dataclass(frozen=True)
class PreparedRuntimeBundle:
    manifest: dict[str, Any]
    files: tuple[RuntimeBundleFile, ...]


def find_runtime_bundle_data_root(project_root: Path) -> Path:
    """Locate the repository's data/ or its source-distribution staging copy."""

    candidates = (
        project_root.resolve().parents[1] / "packages" / "runtime-bundle",
        project_root.resolve() / "runtime_bundle_source" / "data",
    )
    for candidate in candidates:
        if (candidate / "runtime-bundle.json").is_file():
            return candidate
    raise ValueError("Unable to locate packages/runtime-bundle/runtime-bundle.json")


def find_sdk_package_root(project_root: Path) -> Path:
    """Locate the SDK package in the repo or its source-distribution copy."""

    candidates = (
        project_root.resolve().parents[1] / "packages" / "sdk" / "psh_sdk",
        project_root.resolve() / "runtime_bundle_source" / "sdk" / "psh_sdk",
    )
    for candidate in candidates:
        if (candidate / "__init__.py").is_file():
            return candidate
    raise ValueError("Unable to locate packages/sdk/psh_sdk for the runtime package")


def prepare_runtime_bundle(data_root: Path) -> PreparedRuntimeBundle:
    manifest_path = data_root / "runtime-bundle.json"
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Unable to read {manifest_path}: {exc}") from exc

    items = _validate_source_manifest(raw, data_root)
    packaged_items: list[dict[str, Any]] = []
    packaged_files: list[RuntimeBundleFile] = []
    for item in items:
        source_root = _safe_source_path(data_root, item["path"])
        package_path = f"{item['kind']}s/{item['id']}/payload"
        file_entries: list[dict[str, str]] = []
        for source in sorted(source_root.rglob("*")):
            if not source.is_file() or _is_ignored_payload_file(source, source_root):
                continue
            relative = source.relative_to(source_root).as_posix()
            file_entries.append(
                {
                    "path": relative,
                    "sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
                }
            )
            packaged_files.append(
                RuntimeBundleFile(
                    source=source,
                    destination=f"{package_path}/{relative}",
                )
            )
        if not file_entries:
            raise ValueError(f"Runtime bundle item {item['kind']}:{item['id']} has no files")
        if item["kind"] == "skill" and not any(
            entry["path"] == "SKILL.md" for entry in file_entries
        ):
            raise ValueError(f"Runtime bundle skill {item['id']} needs a root SKILL.md")
        packaged_items.append(
            {
                "kind": item["kind"],
                "id": item["id"],
                "version": item["version"],
                "path": package_path,
                "metadata": item["metadata"],
                "files": file_entries,
            }
        )

    return PreparedRuntimeBundle(
        manifest={"schema_version": _SCHEMA_VERSION, "items": packaged_items},
        files=tuple(packaged_files),
    )


def _is_ignored_payload_file(source: Path, source_root: Path) -> bool:
    """Skip editor and interpreter artifacts that must never ship.

    ``__pycache__`` appears whenever a bundled skill's scripts run in place
    (tests, dev stack); including it would make the bundle hash depend on
    whatever happened to execute in the checkout.
    """
    if source.name == ".DS_Store":
        return True
    return "__pycache__" in source.relative_to(source_root).parts


def _validate_source_manifest(raw: Any, data_root: Path) -> list[dict[str, Any]]:
    if not isinstance(raw, dict):
        raise ValueError("Runtime bundle manifest must be an object")
    allowed_root_keys = {"$schema", "schema_version", "items"}
    unknown_root_keys = set(raw) - allowed_root_keys
    if unknown_root_keys:
        raise ValueError(f"Runtime bundle manifest has unknown fields: {sorted(unknown_root_keys)}")
    if raw.get("schema_version") != _SCHEMA_VERSION:
        raise ValueError(f"Runtime bundle schema_version must be {_SCHEMA_VERSION}")
    items = raw.get("items")
    if not isinstance(items, list):
        raise ValueError("Runtime bundle items must be an array")

    seen: set[tuple[str, str]] = set()
    validated: list[dict[str, Any]] = []
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            raise ValueError(f"Runtime bundle item {index} must be an object")
        required = {"kind", "id", "version", "path", "metadata"}
        if set(item) != required:
            raise ValueError(f"Runtime bundle item {index} fields must be {sorted(required)}")
        kind = item["kind"]
        item_id = item["id"]
        version = item["version"]
        path = item["path"]
        metadata = item["metadata"]
        if kind not in _ALLOWED_KINDS:
            raise ValueError(f"Unsupported runtime bundle kind: {kind}")
        if not isinstance(item_id, str) or not _ID_PATTERN.fullmatch(item_id):
            raise ValueError(f"Invalid runtime bundle id: {item_id!r}")
        if not isinstance(version, str) or not version.strip():
            raise ValueError(f"Runtime bundle item {kind}:{item_id} needs a version")
        if not isinstance(path, str):
            raise ValueError(f"Runtime bundle item {kind}:{item_id} needs a path")
        _safe_source_path(data_root, path)
        _validate_metadata(kind, item_id, metadata)
        key = (kind, item_id)
        if key in seen:
            raise ValueError(f"Duplicate runtime bundle item: {kind}:{item_id}")
        seen.add(key)
        validated.append(item)
    return validated


def _validate_metadata(kind: str, item_id: str, metadata: Any) -> None:
    if not isinstance(metadata, dict):
        raise ValueError(f"Runtime bundle item {kind}:{item_id} needs metadata")
    required = {"display_name", "description"}
    if kind == "workspace_template":
        required.add("location")
    if set(metadata) != required:
        raise ValueError(
            f"Runtime bundle item {kind}:{item_id} metadata fields must be {sorted(required)}"
        )
    for field in ("display_name", "description"):
        if not isinstance(metadata[field], str) or not metadata[field].strip():
            raise ValueError(f"Runtime bundle item {kind}:{item_id} needs metadata.{field}")
    if kind == "workspace_template":
        location = metadata["location"]
        if not isinstance(location, dict):
            raise ValueError(f"Runtime bundle item {kind}:{item_id} needs metadata.location")
        allowed = {"type", "path", "base_url", "project_id", "ref", "repo"}
        if set(location) - allowed or not {"type", "path"} <= set(location):
            raise ValueError(f"Runtime bundle item {kind}:{item_id} has invalid location fields")
        if location["type"] not in {"gitlab", "github", "file"}:
            raise ValueError(f"Runtime bundle item {kind}:{item_id} has invalid location type")
        if not isinstance(location["path"], str) or not location["path"].strip():
            raise ValueError(f"Runtime bundle item {kind}:{item_id} needs location.path")


def _safe_source_path(data_root: Path, raw_path: str) -> Path:
    path = PurePosixPath(raw_path)
    if path.is_absolute() or not path.parts or any(part in {"", ".", ".."} for part in path.parts):
        raise ValueError(f"Unsafe runtime bundle path: {raw_path!r}")
    root = data_root.resolve()
    source = (root / Path(*path.parts)).resolve()
    try:
        source.relative_to(root)
    except ValueError as exc:
        raise ValueError(f"Runtime bundle path escapes data/: {raw_path!r}") from exc
    if not source.is_dir():
        raise ValueError(f"Runtime bundle path is not a directory: {raw_path!r}")
    return source
