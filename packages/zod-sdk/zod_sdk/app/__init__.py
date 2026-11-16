"""Batteries-loaded FastAPI base for Zod services.

A service replaces ~80 lines of CORS / lifespan / exception-handler / health
boilerplate with a single ``ZodService(...)`` call::

    from zod_sdk.app import ZodService, mesh

    app = ZodService(
        title="My Service",
        settings=settings,
        mesh=True,
    )

    @router.get("/me")
    async def me(identity = Depends(mesh.require_user)): ...

See :class:`ZodService` for the full constructor surface.
"""

from zod_sdk.mesh import mesh

from .cors import CORSConfig
from .exceptions import (
    ERROR_SCHEMA_VERSION,
    AuthorizationError,
    ConflictError,
    DomainError,
    ErrorBody,
    ErrorEnvelope,
    NotFoundError,
    ServiceUnavailableError,
    TimeoutError,
    ValidationError,
    register_exception_handlers,
)
from .health import ReadinessProbe
from .middleware import REQUEST_ID_HEADER, TRACE_ID_HEADER, ZOD_REQUEST_ID_HEADER
from .observability import ObservabilityConfig, install_observability
from .rate_limit import RateLimitConfig, install_rate_limiting
from .runner import maybe_check_config_and_exit, run_check_config
from .service import ZodService
from .settings import ZodBaseSettings

__all__ = [
    "ERROR_SCHEMA_VERSION",
    "REQUEST_ID_HEADER",
    "TRACE_ID_HEADER",
    "ZOD_REQUEST_ID_HEADER",
    "AuthorizationError",
    "CORSConfig",
    "ConflictError",
    "DomainError",
    "ErrorBody",
    "ErrorEnvelope",
    "NotFoundError",
    "ObservabilityConfig",
    "RateLimitConfig",
    "ReadinessProbe",
    "ServiceUnavailableError",
    "TimeoutError",
    "ValidationError",
    "ZodBaseSettings",
    "ZodService",
    "install_observability",
    "install_rate_limiting",
    "maybe_check_config_and_exit",
    "mesh",
    "register_exception_handlers",
    "run_check_config",
]
