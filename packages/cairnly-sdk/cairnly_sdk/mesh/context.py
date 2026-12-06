"""Mesh actor identity and FastAPI dependency accessor."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from fastapi import HTTPException, Request, status

MeshActor = Literal["user", "service"]
MESH_IDENTITY_STATE_ATTR = "cairnly_mesh_identity"


class MeshAuthError(ValueError):
    """Raised when mesh actor context is missing or invalid."""


@dataclass(frozen=True, slots=True)
class MeshIdentity:
    """A trusted actor inside the Cairnly mesh."""

    actor_type: MeshActor
    service: str | None = None
    user_id: str | None = None
    email: str | None = None
    name: str | None = None
    roles: tuple[str, ...] = ()
    team_id: str | None = None
    session_id: str | None = None
    raw: dict[str, Any] | None = None

    @property
    def is_user(self) -> bool:
        return self.actor_type == "user"

    @property
    def is_service(self) -> bool:
        return self.actor_type == "service"

    @property
    def sub(self) -> str:
        return self.user_id or self.service or ""

    def has_role(self, role: str) -> bool:
        return role in self.roles


def _identity_from_request(request: Request) -> MeshIdentity:
    identity = getattr(request.state, MESH_IDENTITY_STATE_ATTR, None)
    if not isinstance(identity, MeshIdentity):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing mesh actor context",
            headers={"WWW-Authenticate": "Mesh"},
        )
    return identity


class _MeshAccessor:
    """Lazy FastAPI dependency accessor for mesh-protected routes."""

    async def current_actor(self, request: Request) -> MeshIdentity:
        return _identity_from_request(request)

    async def require_user(self, request: Request) -> MeshIdentity:
        identity = _identity_from_request(request)
        if not identity.is_user or not identity.user_id:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="User actor required")
        return identity

    async def optional_user(self, request: Request) -> MeshIdentity | None:
        identity = getattr(request.state, MESH_IDENTITY_STATE_ATTR, None)
        if isinstance(identity, MeshIdentity) and identity.is_user:
            return identity
        return None

    async def require_service(self, request: Request) -> MeshIdentity:
        identity = _identity_from_request(request)
        if not identity.is_service or not identity.service:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Service actor required")
        return identity

    async def require_user_email(self, request: Request) -> str:
        identity = await self.require_user(request)
        if not identity.email:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User email missing")
        return identity.email

    async def get_optional_user_email(self, request: Request) -> str | None:
        identity = await self.optional_user(request)
        return identity.email if identity else None


mesh = _MeshAccessor()


__all__ = [
    "MESH_IDENTITY_STATE_ATTR",
    "MeshActor",
    "MeshAuthError",
    "MeshIdentity",
    "mesh",
]
