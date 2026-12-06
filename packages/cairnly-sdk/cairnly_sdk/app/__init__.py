"""Batteries-loaded FastAPI base for Cairnly services.

A service replaces ~80 lines of CORS / lifespan / exception-handler / health
boilerplate with a single ``CairnlyService(...)`` call::

    from cairnly_sdk.app import CairnlyService, mesh

    app = CairnlyService(
        title="My Service",
        settings=settings,
        mesh=True,
    )

    @router.get("/me")
    async def me(identity = Depends(mesh.require_user)): ...

See :class:`CairnlyService` for the full constructor surface.
"""

from cairnly_sdk.mesh import mesh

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
from .middleware import REQUEST_ID_HEADER, TRACE_ID_HEADER, CAIRNLY_REQUEST_ID_HEADER
from .observability import ObservabilityConfig, install_observability
from .rate_limit import RateLimitConfig, install_rate_limiting
from .runner import maybe_check_config_and_exit, run_check_config
from .service import CairnlyService
from .settings import CairnlyBaseSettings

__all__ = [
    "ERROR_SCHEMA_VERSION",
    "REQUEST_ID_HEADER",
    "TRACE_ID_HEADER",
    "CAIRNLY_REQUEST_ID_HEADER",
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
    "CairnlyBaseSettings",
    "CairnlyService",
    "install_observability",
    "install_rate_limiting",
    "maybe_check_config_and_exit",
    "mesh",
    "register_exception_handlers",
    "run_check_config",
]
