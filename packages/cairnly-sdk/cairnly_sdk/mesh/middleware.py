"""ASGI middleware that verifies inbound mesh actor context."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from .context import MESH_IDENTITY_STATE_ATTR, MeshAuthError, MeshIdentity
from .signing import verify_mesh_headers

DEFAULT_MESH_EXCLUDED_PATH_PREFIXES = frozenset(
    {
        "/health",
        "/ready",
        "/metrics",
        "/docs",
        "/openapi.json",
        "/redoc",
    }
)


class MeshContextMiddleware(BaseHTTPMiddleware):
    """Install trusted mesh identity on ``request.state`` when headers exist."""

    def __init__(
        self,
        app,
        *,
        secret: str,
        max_age_seconds: int = 300,
    ) -> None:
        super().__init__(app)
        self.secret = secret
        self.max_age_seconds = max_age_seconds

    async def dispatch(self, request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        if request.headers.get("x-cairnly-mesh-signature"):
            try:
                identity = verify_mesh_headers(
                    request.headers,
                    secret=self.secret,
                    max_age_seconds=self.max_age_seconds,
                )
            except MeshAuthError:
                setattr(request.state, MESH_IDENTITY_STATE_ATTR, None)
            else:
                setattr(request.state, MESH_IDENTITY_STATE_ATTR, identity)
        return await call_next(request)


class MeshUserStateMiddleware(BaseHTTPMiddleware):
    """Require a signed user actor and expose it on conventional request state.

    This is useful for whole-surface services such as MCP servers where every
    non-health request must come through the gateway mesh, but individual tool
    handlers are not FastAPI routes with dependency injection.
    """

    def __init__(
        self,
        app,
        *,
        secret: str,
        excluded_path_prefixes: Iterable[str] | None = None,
        max_age_seconds: int = 300,
    ) -> None:
        super().__init__(app)
        if not secret:
            raise ValueError("MeshUserStateMiddleware requires CAIRNLY_MESH_SECRET")
        self.secret = secret
        self.max_age_seconds = max_age_seconds
        self.excluded_path_prefixes = frozenset(
            excluded_path_prefixes or DEFAULT_MESH_EXCLUDED_PATH_PREFIXES
        )

    async def dispatch(
        self,
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        if request.method == "OPTIONS" or self._is_excluded(request.url.path):
            return await call_next(request)

        try:
            identity = verify_mesh_headers(
                request.headers,
                secret=self.secret,
                max_age_seconds=self.max_age_seconds,
            )
        except MeshAuthError:
            return JSONResponse(
                status_code=401,
                content={"detail": "Missing or invalid mesh actor context."},
                headers={"WWW-Authenticate": "Mesh"},
            )

        if not identity.is_user or not identity.user_id:
            return JSONResponse(
                status_code=403,
                content={"detail": "User actor required."},
            )

        self._install_state(request, identity)
        return await call_next(request)

    def _is_excluded(self, path: str) -> bool:
        normalized = path.rstrip("/") or "/"
        return any(
            normalized == prefix.rstrip("/") or normalized.startswith(prefix)
            for prefix in self.excluded_path_prefixes
        )

    @staticmethod
    def _install_state(request: Request, identity: MeshIdentity) -> None:
        setattr(request.state, MESH_IDENTITY_STATE_ATTR, identity)
        request.state.user_id = identity.user_id
        request.state.authenticated_user_id = identity.user_id
        request.state.authenticated_user_email = identity.email
        request.state.authenticated_user_name = identity.name
        request.state.authenticated_user_roles = identity.roles
        request.state.authenticated_team_id = identity.team_id
        request.state.authenticated_session_id = identity.session_id
        request.state.auth_method = "mesh"
        request.state.user_info = {
            "id": identity.user_id,
            "email": identity.email,
            "name": identity.name,
            "roles": list(identity.roles),
            "team_id": identity.team_id,
            "session_id": identity.session_id,
        }


__all__ = [
    "DEFAULT_MESH_EXCLUDED_PATH_PREFIXES",
    "MeshContextMiddleware",
    "MeshUserStateMiddleware",
]
