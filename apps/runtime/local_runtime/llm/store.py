from __future__ import annotations

import asyncio
import builtins
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from local_runtime.persistence.sql.engine import open_db

from .schemas import LlmProviderConfig


class LlmProviderStoreConflictError(Exception):
    """Raised when a provider create would overwrite an existing provider."""


class LlmProviderStoreNotFoundError(Exception):
    """Raised when an atomic provider mutation targets a missing provider."""


class LlmProviderStore:
    """SQLite-backed runtime LLM provider registry.

    The registry can be mutated by parallel runtime processes sharing the same
    data dir. SQLite's WAL mode plus ``BEGIN IMMEDIATE`` gives us cross-process
    writer serialization without a bespoke lock file protocol.
    """

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._init_lock = asyncio.Lock()
        self._initialized = False
        self._write_lock = asyncio.Lock()

    async def list(self) -> builtins.list[LlmProviderConfig]:
        await self._ensure_schema()
        conn = await open_db(self._db_path)
        try:
            cursor = await conn.execute(
                """
                SELECT id, kind, display_name, base_url, api_key, enabled, models, created_at, updated_at
                FROM llm_provider
                ORDER BY kind COLLATE NOCASE, display_name COLLATE NOCASE
                """
            )
            rows = await cursor.fetchall()
            await cursor.close()
            return [self._provider_from_row(row) for row in rows]
        finally:
            await conn.close()

    async def get(self, provider_id: str) -> LlmProviderConfig | None:
        await self._ensure_schema()
        conn = await open_db(self._db_path)
        try:
            provider = await self._get_provider(conn, provider_id)
            return provider
        finally:
            await conn.close()

    async def save(self, provider: LlmProviderConfig) -> LlmProviderConfig:
        async with self._write_lock:
            await self._ensure_schema()
            conn = await open_db(self._db_path)
            try:
                await conn.execute("BEGIN IMMEDIATE")
                await self._upsert_provider(conn, provider)
                await conn.commit()
                return provider
            except BaseException:
                await conn.rollback()
                raise
            finally:
                await conn.close()

    async def create(
        self,
        factory: Callable[[builtins.list[LlmProviderConfig]], LlmProviderConfig],
    ) -> LlmProviderConfig:
        async with self._write_lock:
            await self._ensure_schema()
            conn = await open_db(self._db_path)
            try:
                await conn.execute("BEGIN IMMEDIATE")
                existing = await self._list_providers(conn)
                provider = factory(existing)
                if await self._get_provider(conn, provider.id) is not None:
                    raise LlmProviderStoreConflictError(provider.id)
                await self._upsert_provider(conn, provider)
                await conn.commit()
                return provider
            except BaseException:
                await conn.rollback()
                raise
            finally:
                await conn.close()

    async def update(
        self,
        provider_id: str,
        mutator: Callable[[LlmProviderConfig], LlmProviderConfig],
    ) -> LlmProviderConfig:
        async with self._write_lock:
            await self._ensure_schema()
            conn = await open_db(self._db_path)
            try:
                await conn.execute("BEGIN IMMEDIATE")
                current = await self._get_provider(conn, provider_id)
                if current is None:
                    raise LlmProviderStoreNotFoundError(provider_id)
                updated = mutator(current)
                if updated.id != provider_id:
                    raise ValueError("provider mutation cannot change provider id")
                await self._upsert_provider(conn, updated)
                await conn.commit()
                return updated
            except BaseException:
                await conn.rollback()
                raise
            finally:
                await conn.close()

    async def delete(self, provider_id: str) -> bool:
        async with self._write_lock:
            await self._ensure_schema()
            conn = await open_db(self._db_path)
            try:
                await conn.execute("BEGIN IMMEDIATE")
                cursor = await conn.execute(
                    "DELETE FROM llm_provider WHERE id = ?",
                    (provider_id,),
                )
                deleted = cursor.rowcount > 0
                await cursor.close()
                await conn.commit()
                return deleted
            except BaseException:
                await conn.rollback()
                raise
            finally:
                await conn.close()

    async def _ensure_schema(self) -> None:
        if self._initialized:
            return
        async with self._init_lock:
            if self._initialized:
                return
            conn = await open_db(self._db_path)
            try:
                await conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS llm_provider (
                        id TEXT PRIMARY KEY,
                        kind TEXT NOT NULL,
                        display_name TEXT NOT NULL,
                        base_url TEXT,
                        api_key TEXT,
                        enabled INTEGER NOT NULL DEFAULT 1,
                        models TEXT NOT NULL DEFAULT '[]',
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_llm_provider_kind_name
                        ON llm_provider(kind, display_name);
                    """
                )
                await conn.commit()
                self._initialized = True
            finally:
                await conn.close()

    async def _list_providers(self, conn: Any) -> builtins.list[LlmProviderConfig]:
        cursor = await conn.execute(
            """
            SELECT id, kind, display_name, base_url, api_key, enabled, models, created_at, updated_at
            FROM llm_provider
            ORDER BY kind COLLATE NOCASE, display_name COLLATE NOCASE
            """
        )
        rows = await cursor.fetchall()
        await cursor.close()
        return [self._provider_from_row(row) for row in rows]

    async def _get_provider(self, conn: Any, provider_id: str) -> LlmProviderConfig | None:
        cursor = await conn.execute(
            """
            SELECT id, kind, display_name, base_url, api_key, enabled, models, created_at, updated_at
            FROM llm_provider
            WHERE id = ?
            """,
            (provider_id,),
        )
        row = await cursor.fetchone()
        await cursor.close()
        return self._provider_from_row(row) if row is not None else None

    async def _upsert_provider(self, conn: Any, provider: LlmProviderConfig) -> None:
        await conn.execute(
            """
            INSERT INTO llm_provider (
                id, kind, display_name, base_url, api_key, enabled, models, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                display_name = excluded.display_name,
                base_url = excluded.base_url,
                api_key = excluded.api_key,
                enabled = excluded.enabled,
                models = excluded.models,
                updated_at = excluded.updated_at
            """,
            (
                provider.id,
                provider.kind,
                provider.display_name,
                provider.base_url,
                provider.api_key,
                1 if provider.enabled else 0,
                json.dumps(
                    [model.model_dump(mode="json") for model in provider.models],
                    separators=(",", ":"),
                ),
                provider.created_at,
                provider.updated_at,
            ),
        )

    def _provider_from_row(self, row: Any) -> LlmProviderConfig:
        try:
            models = json.loads(row["models"])
        except (TypeError, ValueError):
            models = []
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


def build_llm_provider_store(data_dir: Path) -> LlmProviderStore:
    return LlmProviderStore(data_dir / "llm-registry.sqlite3")
