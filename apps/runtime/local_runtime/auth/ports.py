"""Auth store port — abstract interface for auth token persistence."""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any


class BaseAuthStore(ABC):
    """Common auth-store interface used by the identity facade."""

    @abstractmethod
    async def load(self, provider: str = "supabase") -> dict[str, Any] | None:
        raise NotImplementedError

    async def load_user(self, provider: str = "supabase") -> dict[str, Any] | None:
        payload = await self.load(provider)
        if payload is None:
            return None
        user = payload.get("user")
        if isinstance(user, dict):
            return user
        return payload

    async def load_access_token(self, provider: str = "supabase") -> str | None:
        payload = await self.load(provider)
        token = payload.get("access_token") if isinstance(payload, dict) else None
        return token if isinstance(token, str) and token else None

    @abstractmethod
    async def save(self, auth_payload: dict[str, Any], provider: str = "supabase") -> None:
        raise NotImplementedError

    @abstractmethod
    async def clear(self, provider: str = "supabase") -> None:
        raise NotImplementedError
