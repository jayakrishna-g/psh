"""Batteries-loaded FastAPI base for psh services.

A service replaces ~80 lines of CORS / lifespan / exception-handler / health
boilerplate with a single ``PshService(...)`` call::

    from psh_sdk.app import PshService, mesh

    app = PshService(
        title="My Service",
        settings=settings,
        mesh=True,
    )

    @router.get("/me")
    async def me(identity = Depends(mesh.require_user)): ...

See :class:`PshService` for the full constructor surface.
"""

from psh_sdk.mesh import mesh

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
from .middleware import REQUEST_ID_HEADER, TRACE_ID_HEADER, PSH_REQUEST_ID_HEADER
from .observability import ObservabilityConfig, install_observability
from .rate_limit import RateLimitConfig, install_rate_limiting
from .runner import maybe_check_config_and_exit, run_check_config
from .service import PshService
from .settings import PshBaseSettings

__all__ = [
    "ERROR_SCHEMA_VERSION",
    "REQUEST_ID_HEADER",
    "TRACE_ID_HEADER",
    "PSH_REQUEST_ID_HEADER",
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
    "PshBaseSettings",
    "PshService",
    "install_observability",
    "install_rate_limiting",
    "maybe_check_config_and_exit",
    "mesh",
    "register_exception_handlers",
    "run_check_config",
]
