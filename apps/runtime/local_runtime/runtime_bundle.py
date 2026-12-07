"""Read immutable templates and skills selected for the runtime package."""

from __future__ import annotations

import atexit
import hashlib
import json
from contextlib import ExitStack
from dataclasses import dataclass
from functools import cache, lru_cache
from importlib.resources import as_file, files
from importlib.resources.abc import Traversable
from pathlib import Path, PurePosixPath
from threading import Lock
from typing import Literal

from local_runtime.schemas.runtime_bundle import RuntimeBundleItem, RuntimeBundleManifest

_SCHEMA_VERSION = 1
_RESOURCE_CONTEXTS = ExitStack()
_RESOURCE_CONTEXTS_LOCK = Lock()
atexit.register(_RESOURCE_CONTEXTS.close)


@dataclass(frozen=True)
class _LoadedRuntimeBundle:
    manifest: RuntimeBundleManifest
    root: Traversable


def get_runtime_bundle_item(
    kind: Literal["skill", "workspace_template"],
    item_id: str,
) -> RuntimeBundleItem | None:
    for item in get_runtime_bundle_items(kind):
        if item.id == item_id:
            return item
    return None


def get_runtime_bundle_items(
    kind: Literal["skill", "workspace_template"],
) -> tuple[RuntimeBundleItem, ...]:
    return tuple(item for item in _load_runtime_bundle().manifest.items if item.kind == kind)


@cache
def get_runtime_bundle_item_directory(
    kind: Literal["skill", "workspace_template"],
    item_id: str,
) -> Path | None:
    """Return a process-lifetime filesystem path for a bundled payload."""

    item = get_runtime_bundle_item(kind, item_id)
    if item is None:
        return None
    resource = _join_resource(_load_runtime_bundle().root, item.path)
    if not resource.is_dir():
        raise RuntimeError(f"Bundled {kind} {item_id} payload is missing")
    with _RESOURCE_CONTEXTS_LOCK:
        return _RESOURCE_CONTEXTS.enter_context(as_file(resource)).resolve()


def read_runtime_bundle_item_files(
    item: RuntimeBundleItem,
) -> list[tuple[PurePosixPath, bytes]]:
    root = _join_resource(_load_runtime_bundle().root, item.path)
    if item.files:
        result: list[tuple[PurePosixPath, bytes]] = []
        for expected in item.files:
            relative = _safe_relative_path(expected.path)
            resource = _join_resource(root, relative.as_posix())
            if not resource.is_file():
                raise RuntimeError(
                    f"Bundled {item.kind} {item.id} is missing {relative.as_posix()}"
                )
            content = resource.read_bytes()
            digest = hashlib.sha256(content).hexdigest()
            if digest != expected.sha256:
                raise RuntimeError(
                    f"Bundled {item.kind} {item.id} failed integrity validation for "
                    f"{relative.as_posix()}"
                )
            result.append((relative, content))
        return result
    return _read_resource_tree(root)


@lru_cache(maxsize=1)
def _load_runtime_bundle() -> _LoadedRuntimeBundle:
    packaged_root = files("local_runtime").joinpath("_bundled_data")
    packaged_manifest = packaged_root.joinpath("manifest.json")
    if packaged_manifest.is_file():
        return _validate_loaded_manifest(
            packaged_manifest.read_text(encoding="utf-8"), packaged_root
        )

    for parent in Path(__file__).resolve().parents:
        data_root = parent / "packages" / "runtime-bundle"
        source_manifest = data_root / "runtime-bundle.json"
        if source_manifest.is_file():
            return _validate_loaded_manifest(
                source_manifest.read_text(encoding="utf-8"),
                data_root,
            )
    raise RuntimeError("Runtime bundle manifest is missing")


def _validate_loaded_manifest(raw: str, root: Traversable) -> _LoadedRuntimeBundle:
    try:
        payload = json.loads(raw)
        manifest = RuntimeBundleManifest.model_validate(payload)
    except (json.JSONDecodeError, ValueError) as exc:
        raise RuntimeError("Runtime bundle manifest is invalid") from exc
    if manifest.schema_version != _SCHEMA_VERSION:
        raise RuntimeError(f"Unsupported runtime bundle schema version: {manifest.schema_version}")
    seen: set[tuple[str, str]] = set()
    for item in manifest.items:
        key = (item.kind, item.id)
        if key in seen:
            raise RuntimeError(f"Duplicate runtime bundle item: {item.kind}:{item.id}")
        seen.add(key)
        _safe_relative_path(item.path)
    return _LoadedRuntimeBundle(manifest=manifest, root=root)


def _read_resource_tree(
    root: Traversable,
    relative_root: PurePosixPath = PurePosixPath(),
) -> list[tuple[PurePosixPath, bytes]]:
    result: list[tuple[PurePosixPath, bytes]] = []
    for entry in sorted(root.iterdir(), key=lambda item: item.name):
        if entry.name == ".DS_Store":
            continue
        relative = relative_root / entry.name
        if entry.is_file():
            result.append((relative, entry.read_bytes()))
        elif entry.is_dir():
            result.extend(_read_resource_tree(entry, relative))
    return result


def _join_resource(root: Traversable, raw_path: str) -> Traversable:
    path = _safe_relative_path(raw_path)
    resource = root
    for part in path.parts:
        resource = resource.joinpath(part)
    return resource


def _safe_relative_path(raw_path: str) -> PurePosixPath:
    path = PurePosixPath(raw_path)
    if path.is_absolute() or not path.parts or any(part in {"", ".", ".."} for part in path.parts):
        raise RuntimeError(f"Unsafe runtime bundle path: {raw_path!r}")
    return path
