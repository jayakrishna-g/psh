"""SQLAlchemy-backed auth token store."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete as sa_delete
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from local_runtime.auth.ports import BaseAuthStore
from local_runtime.persistence.sql.models import AuthTokenModel


class SqliteAuthTokenStore(BaseAuthStore):
    """Persistent auth state stored via SQLAlchemy."""

    def __init__(self, session_factory: async_sessionmaker[AsyncSession]) -> None:
        self._session_factory = session_factory

    async def load(self, provider: str = "supabase") -> dict[str, Any] | None:
        async with self._session_factory() as session:
            result = await session.execute(
                select(AuthTokenModel)
                .where(AuthTokenModel.provider == provider)
                .order_by(AuthTokenModel.updated_at.desc())
                .limit(1)
            )
            token = result.scalar_one_or_none()
        if token is None:
            return None
        data = token.data
        return data if isinstance(data, dict) else None

    async def save(self, auth_payload: dict[str, Any], provider: str = "supabase") -> None:
        now = datetime.now(UTC).isoformat()
        async with self._session_factory() as session:
            result = await session.execute(
                select(AuthTokenModel)
                .where(AuthTokenModel.provider == provider)
                .limit(1)
            )
            existing = result.scalar_one_or_none()
            if existing:
                existing.data = auth_payload
                existing.updated_at = now
            else:
                session.add(
                    AuthTokenModel(
                        id=f"auth_{uuid.uuid4().hex[:12]}",
                        provider=provider,
                        data=auth_payload,
                        created_at=now,
                        updated_at=now,
                    )
                )
            await session.commit()

    async def clear(self, provider: str = "supabase") -> None:
        async with self._session_factory() as session:
            await session.execute(
                sa_delete(AuthTokenModel).where(AuthTokenModel.provider == provider)
            )
            await session.commit()


AuthTokenStore = SqliteAuthTokenStore

__all__ = ["AuthTokenStore", "SqliteAuthTokenStore"]
