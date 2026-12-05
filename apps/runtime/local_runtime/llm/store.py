"""The runtime's LLM provider registry, kept in a JSON file.

Providers live in ``<data dir>/llm-providers.json``::

    {"version": 1, "providers": [{"id": ..., "kind": ..., "models": [...]}]}

It is a plain file you can read, back up and edit by hand (while the runtime
is stopped). It holds provider API keys, so it is written with owner-only
permissions.

Several runtime processes can share one data dir, so every change runs as a
read-modify-write under a lock file (``llm-providers.json.lock``), and the new
contents replace the file atomically. Readers never see a half-written file.

Older runtimes kept the registry in ``llm-registry.sqlite3``. The first time
the JSON file is needed and does not exist, its providers are imported and the
SQLite file is renamed to ``llm-registry.sqlite3.migrated``.
"""

from __future__ import annotations

import asyncio
import builtins
import json
import os
import sqlite3
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

import structlog
from filelock import FileLock

from .schemas import LlmProviderConfig

logger = structlog.get_logger(__name__)

REGISTRY_FILENAME = "llm-providers.json"
LEGACY_SQLITE_FILENAME = "llm-registry.sqlite3"
FORMAT_VERSION = 1
_LOCK_TIMEOUT_SECONDS = 30.0


class LlmProviderStoreConflictError(Exception):
    """Raised when a provider create would overwrite an existing provider."""


class LlmProviderStoreNotFoundError(Exception):
    """Raised when an atomic provider mutation targets a missing provider."""


class LlmProviderStoreCorruptError(Exception):
    """Raised when the registry exists but cannot be read, instead of losing what it holds."""


def _sorted(providers: builtins.list[LlmProviderConfig]) -> builtins.list[LlmProviderConfig]:
    return sorted(providers, key=lambda p: (p.kind.casefold(), p.display_name.casefold()))


class LlmProviderStore:
    """JSON-file-backed runtime LLM provider registry."""

    def __init__(self, path: Path, *, legacy_sqlite_path: Path | None = None) -> None:
        self.path = path
        self._legacy_sqlite_path = legacy_sqlite_path
        self._lock = FileLock(str(path) + ".lock", timeout=_LOCK_TIMEOUT_SECONDS)

    # -- public API --------------------------------------------------------

    async def list(self) -> builtins.list[LlmProviderConfig]:
        return await asyncio.to_thread(self._list_sync)

    async def get(self, provider_id: str) -> LlmProviderConfig | None:
        providers = await self.list()
        return next((p for p in providers if p.id == provider_id), None)

    async def save(self, provider: LlmProviderConfig) -> LlmProviderConfig:
        def change(providers: builtins.list[LlmProviderConfig]) -> LlmProviderConfig:
            for index, existing in enumerate(providers):
                if existing.id == provider.id:
                    # An upsert keeps the original creation time.
                    providers[index] = provider.model_copy(update={"created_at": existing.created_at})
                    return providers[index]
            providers.append(provider)
            return provider

        return await asyncio.to_thread(lambda: self._mutate_sync(change))

    async def create(
        self,
        factory: Callable[[builtins.list[LlmProviderConfig]], LlmProviderConfig],
    ) -> LlmProviderConfig:
        def change(providers: builtins.list[LlmProviderConfig]) -> LlmProviderConfig:
            provider = factory(_sorted(list(providers)))
            if any(p.id == provider.id for p in providers):
                raise LlmProviderStoreConflictError(provider.id)
            providers.append(provider)
            return provider

        return await asyncio.to_thread(lambda: self._mutate_sync(change))

    async def update(
        self,
        provider_id: str,
        mutator: Callable[[LlmProviderConfig], LlmProviderConfig],
    ) -> LlmProviderConfig:
        def change(providers: builtins.list[LlmProviderConfig]) -> LlmProviderConfig:
            for index, current in enumerate(providers):
                if current.id == provider_id:
                    updated = mutator(current)
                    if updated.id != provider_id:
                        raise ValueError("provider mutation cannot change provider id")
                    providers[index] = updated
                    return updated
            raise LlmProviderStoreNotFoundError(provider_id)

        return await asyncio.to_thread(lambda: self._mutate_sync(change))

    async def delete(self, provider_id: str) -> bool:
        def change(providers: builtins.list[LlmProviderConfig]) -> bool:
            kept = [p for p in providers if p.id != provider_id]
            deleted = len(kept) != len(providers)
            providers[:] = kept
            return deleted

        return await asyncio.to_thread(lambda: self._mutate_sync(change))

    # -- file handling -----------------------------------------------------

    def _list_sync(self) -> builtins.list[LlmProviderConfig]:
        if not self.path.exists() and self._legacy_sqlite_path is not None and self._legacy_sqlite_path.exists():
            # Migration writes, so it takes the lock like any other change.
            return _sorted(self._mutate_sync(lambda providers: list(providers)))
        return _sorted(self._read_sync()[0])

    def _mutate_sync[T](self, change: Callable[[builtins.list[LlmProviderConfig]], T]) -> T:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock:
            unreadable: builtins.list[Any] = []
            if self.path.exists():
                providers, unreadable = self._read_sync()
            else:
                providers = self._import_legacy_sync()
            result = change(providers)
            self._write_sync(providers, unreadable)
            self._retire_legacy_sync()
            return result

    def _read_sync(self) -> tuple[builtins.list[LlmProviderConfig], builtins.list[Any]]:
        """The providers, and the raw entries this version cannot use.

        Those entries are written back untouched: a hand-edit typo or a newer
        version's provider must not lose its API key on the next change.
        """
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return [], []
        except (OSError, ValueError) as error:
            raise LlmProviderStoreCorruptError(f"{self.path} is not a readable provider registry") from error
        entries = raw.get("providers") if isinstance(raw, dict) else None
        if not isinstance(entries, builtins.list):
            raise LlmProviderStoreCorruptError(f"{self.path} has no 'providers' list")
        providers: builtins.list[LlmProviderConfig] = []
        unreadable: builtins.list[Any] = []
        for entry in entries:
            try:
                providers.append(LlmProviderConfig.model_validate(entry))
            except ValueError as error:
                unreadable.append(entry)
                # Not the traceback: a validation error can quote the API key.
                logger.warning("Skipping invalid LLM provider entry", path=str(self.path), error=type(error).__name__)
        return providers, unreadable

    def _write_sync(self, providers: builtins.list[LlmProviderConfig], unreadable: builtins.list[Any]) -> None:
        payload = {
            "version": FORMAT_VERSION,
            "providers": [p.model_dump(mode="json") for p in _sorted(providers)] + unreadable,
        }
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".llm-providers-", suffix=".json")
        try:
            # mkstemp already creates the file owner-only (0600) on POSIX.
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, indent=2)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self.path)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise

    def _import_legacy_sync(self) -> builtins.list[LlmProviderConfig]:
        legacy = self._legacy_sqlite_path
        if legacy is None or not legacy.exists():
            return []
        conn: sqlite3.Connection | None = None
        try:
            conn = sqlite3.connect(f"{legacy.resolve().as_uri()}?mode=ro", uri=True)
            conn.row_factory = sqlite3.Row
            if not conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'llm_provider'").fetchone():
                return []
            rows = conn.execute(
                "SELECT id, kind, display_name, base_url, api_key, enabled, models, created_at, updated_at "
                "FROM llm_provider"
            ).fetchall()
        except sqlite3.Error as error:
            # Leave the file in place, so the import runs again once it is readable.
            raise LlmProviderStoreCorruptError(f"{legacy} could not be imported") from error
        finally:
            if conn is not None:
                conn.close()
        providers = [p for p in (_provider_from_legacy_row(row) for row in rows) if p is not None]
        logger.info("Imported LLM providers from SQLite", count=len(providers), path=str(legacy))
        return providers

    def _retire_legacy_sync(self) -> None:
        legacy = self._legacy_sqlite_path
        if legacy is None or not legacy.exists():
            return
        try:
            for suffix in ("", "-wal", "-shm"):
                source = legacy.with_name(legacy.name + suffix)
                if source.exists():
                    source.replace(legacy.with_name(legacy.name + ".migrated" + suffix))
        except OSError:
            logger.warning("Could not rename the legacy LLM provider registry", path=str(legacy), exc_info=True)


def _provider_from_legacy_row(row: Any) -> LlmProviderConfig | None:
    try:
        models = json.loads(row["models"])
    except (TypeError, ValueError):
        models = []
    try:
        return LlmProviderConfig.model_validate(
            {
                "id": row["id"],
                "kind": row["kind"],
                "display_name": row["display_name"],
                "base_url": row["base_url"],
                "api_key": row["api_key"],
                "enabled": bool(row["enabled"]),
                "models": models if isinstance(models, list) else [],
                "created_at": row["created_at"],
                "updated_at": row["updated_at"],
            }
        )
    except ValueError as error:
        logger.warning("Skipping invalid legacy LLM provider row", provider_id=row["id"], error=type(error).__name__)
        return None


def build_llm_provider_store(data_dir: Path) -> LlmProviderStore:
    return LlmProviderStore(
        data_dir / REGISTRY_FILENAME,
        legacy_sqlite_path=data_dir / LEGACY_SQLITE_FILENAME,
    )
