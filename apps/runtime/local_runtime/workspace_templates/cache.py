"""Versioned disk cache for complete workspace template payloads."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
import time
from pathlib import Path, PurePosixPath

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.workspace_templates.schema import (
    CachedWorkspaceTemplateCatalog,
    WorkspaceTemplateMetadata,
    WorkspaceTemplateSnapshotManifest,
)

_CACHE_SCHEMA_VERSION = 1


class WorkspaceTemplateCache:
    def __init__(self, data_dir: Path) -> None:
        self.root = data_dir / "cache" / "workspace-templates"

    @property
    def _catalog_file(self) -> Path:
        return self.root / "catalog.json"

    def read_catalog(self) -> CachedWorkspaceTemplateCatalog | None:
        try:
            payload = json.loads(self._catalog_file.read_text(encoding="utf-8"))
            catalog = CachedWorkspaceTemplateCatalog.model_validate(payload)
            if catalog.schema_version != _CACHE_SCHEMA_VERSION:
                return None
            return catalog
        except (OSError, ValueError):
            return None

    def write_catalog(self, catalog: CachedWorkspaceTemplateCatalog) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        temp_path = self._catalog_file.with_suffix(f".{os.getpid()}.tmp")
        temp_path.write_text(
            json.dumps(catalog.model_dump(mode="json"), indent=2) + "\n",
            encoding="utf-8",
        )
        atomic_replace(temp_path, self._catalog_file)

    def upsert_catalog_entry(
        self,
        template: WorkspaceTemplateMetadata,
    ) -> CachedWorkspaceTemplateCatalog:
        existing = self.read_catalog()
        items = [
            item
            for item in (existing.items if existing is not None else [])
            if item.category != template.category
        ]
        items.append(template)
        catalog = CachedWorkspaceTemplateCatalog(
            fetched_at=existing.fetched_at if existing is not None else time.time(),
            complete=existing.complete if existing is not None else False,
            items=items,
        )
        self.write_catalog(catalog)
        return catalog

    def has_snapshot(self, template: WorkspaceTemplateMetadata) -> bool:
        return self._read_snapshot_manifest(template) is not None

    def read_snapshot_files(
        self,
        template: WorkspaceTemplateMetadata,
    ) -> list[tuple[PurePosixPath, bytes]]:
        manifest = self._read_snapshot_manifest(template)
        if manifest is None:
            return []
        payload_root = self._snapshot_dir(template) / "payload"
        return [
            (PurePosixPath(relative), (payload_root / Path(*PurePosixPath(relative).parts)).read_bytes())
            for relative in manifest.files
        ]

    def store_snapshot(
        self,
        template: WorkspaceTemplateMetadata,
        files: list[tuple[PurePosixPath, bytes]],
    ) -> None:
        if self.has_snapshot(template):
            return

        snapshots_root = self.root / "snapshots"
        snapshots_root.mkdir(parents=True, exist_ok=True)
        temp_root = Path(tempfile.mkdtemp(prefix=".workspace-template-", dir=snapshots_root))
        try:
            payload_root = temp_root / "payload"
            relative_files: list[str] = []
            for relative_path, content in sorted(files, key=lambda item: item[0].as_posix()):
                target = self._payload_target(payload_root, relative_path)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
                relative_files.append(relative_path.as_posix())

            manifest = WorkspaceTemplateSnapshotManifest(
                metadata=template,
                files=relative_files,
            )
            (temp_root / "manifest.json").write_text(
                json.dumps(manifest.model_dump(mode="json"), indent=2) + "\n",
                encoding="utf-8",
            )

            target_root = self._snapshot_dir(template)
            if target_root.exists():
                shutil.rmtree(target_root)
            os.replace(temp_root, target_root)
        finally:
            if temp_root.exists():
                shutil.rmtree(temp_root)

    def _read_snapshot_manifest(
        self,
        template: WorkspaceTemplateMetadata,
    ) -> WorkspaceTemplateSnapshotManifest | None:
        snapshot_root = self._snapshot_dir(template)
        try:
            payload = json.loads((snapshot_root / "manifest.json").read_text(encoding="utf-8"))
            manifest = WorkspaceTemplateSnapshotManifest.model_validate(payload)
            if manifest.schema_version != _CACHE_SCHEMA_VERSION or manifest.metadata != template:
                return None
            payload_root = snapshot_root / "payload"
            if not manifest.files:
                return None
            for relative in manifest.files:
                relative_path = PurePosixPath(relative)
                if not self._payload_target(payload_root, relative_path).is_file():
                    return None
            return manifest
        except (OSError, ValueError):
            return None

    def _snapshot_dir(self, template: WorkspaceTemplateMetadata) -> Path:
        raw_key = f"{template.category}\0{template.version}".encode()
        digest = hashlib.sha256(raw_key).hexdigest()[:24]
        return self.root / "snapshots" / digest

    @staticmethod
    def _payload_target(payload_root: Path, relative_path: PurePosixPath) -> Path:
        if (
            relative_path.is_absolute()
            or not relative_path.parts
            or any(part in {"", ".", ".."} for part in relative_path.parts)
        ):
            raise ValueError(f"Unsafe cached workspace template path: {relative_path}")
        root = payload_root.resolve()
        target = (root / Path(*relative_path.parts)).resolve()
        target.relative_to(root)
        return target
