"""Signed service-to-service mesh client."""

from __future__ import annotations

from .context import MeshIdentity
from .signing import build_mesh_headers


class CairnlyMeshClient:
    """Build signed headers for internal service calls."""

    def __init__(
        self,
        *,
        service_name: str,
        secret: str,
    ) -> None:
        self.service_name = service_name
        self.secret = secret

    def headers_for(
        self,
        actor: MeshIdentity | None = None,
        *,
        request_id: str | None = None,
    ) -> dict[str, str]:
        actor = actor or MeshIdentity(actor_type="service", service=self.service_name)
        return build_mesh_headers(
            secret=self.secret,
            actor=actor,
            service_name=self.service_name,
            request_id=request_id,
        )


__all__ = ["CairnlyMeshClient"]
