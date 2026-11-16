"""Auth token storage over the ``py-key-value-aio`` async KV abstraction.

Replaces the hand-rolled atomic-write file store: the KV backend owns
durability and on-disk permissions, so we stop reimplementing temp-file +
fsync + rename + chmod ourselves. The backend is *injected* so today's
file-tree store can be swapped for an OS keyring (or any other) backend later
without touching this adapter or ``AuthFacade``. See
``[[project_runtime_weakpoint_audit]]``.
"""

from __future__ import annotations

import warnings
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import structlog

from local_runtime.auth.ports import BaseAuthStore

logger = structlog.get_logger(__name__)

# All auth entries live in one KV collection, keyed by provider ("supabase").
_COLLECTION = "auth"


def build_filetree_kv(data_directory: Path) -> Any:
    """Durable, owner-only (0600) file-tree KV backend — no extra services.

    This is the default auth backend; swapping to ``KeyringStore`` later only
    changes this builder, not the adapter or facade.
    """
    from key_value.aio.stores.filetree import FileTreeStore

    with warnings.catch_warnings():
        # py-key-value stores emit an "unstable API" UserWarning on construction.
        warnings.simplefilter("ignore", UserWarning)
        return FileTreeStore(data_directory=str(data_directory))


class KeyValueAuthStore(BaseAuthStore):
    """Maps the auth-store port onto any ``py-key-value-aio`` async backend."""

    def __init__(self, kv: Any) -> None:
        self._kv = kv

    async def load(self, provider: str = "supabase") -> dict[str, Any] | None:
        payload = await self._kv.get(provider, collection=_COLLECTION)
        return payload if isinstance(payload, dict) else None

    async def save(self, auth_payload: dict[str, Any], provider: str = "supabase") -> None:
        payload = {
            **auth_payload,
            "provider": provider,
            "updated_at": datetime.now(UTC).isoformat(),
        }
        await self._kv.put(provider, payload, collection=_COLLECTION)

    async def clear(self, provider: str = "supabase") -> None:
        await self._kv.delete(provider, collection=_COLLECTION)


__all__ = ["KeyValueAuthStore", "build_filetree_kv"]
