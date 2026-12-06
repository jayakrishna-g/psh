"""``CairnlyService`` -- FastAPI subclass with the standard Cairnly middleware stack.

A service does:

    from cairnly_sdk.app import CairnlyService

    app = CairnlyService(title="My Service", settings=settings, mesh=True)
    app.include_router(my_router)

    @app.lifespan_hook
    @asynccontextmanager
    async def init_db(app):
        app.state.db = await connect()
        yield
        await app.state.db.close()

    @app.readiness_probe
    async def db_alive():
        return await app.state.db.ping()

That replaces ~80 lines of CORS / lifespan / exception-handler / health-route
boilerplate that every service was duplicating.
"""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractAsyncContextManager
from typing import TYPE_CHECKING, Any

from fastapi import FastAPI

from .cors import CORSConfig, install_cors
from .exceptions import register_exception_handlers
from .health import ReadinessProbe, make_health_router
from .lifespan import LifespanHook, compose, discovery_setup_hook
from .middleware import REQUEST_ID_HEADER, AccessLogMiddleware, RequestContextMiddleware
from .observability import ObservabilityConfig, install_observability
from .rate_limit import RateLimitConfig, install_rate_limiting
from .runner import maybe_check_config_and_exit

if TYPE_CHECKING:
    from cairnly_sdk.discovery import ServiceLocator


class CairnlyService(FastAPI):
    """FastAPI subclass with batteries-loaded scaffolding.

    The constructor takes top-level *configuration* (what the service IS).
    Behavior is registered through inherited FastAPI APIs (`include_router`,
    `add_middleware`) and CairnlyService extensions (`lifespan_hook`,
    `readiness_probe`, `prefetch`).
    """

    _DEFAULT_CORS = object()  # sentinel for "use permissive default"

    def __init__(
        self,
        *,
        title: str,
        version: str = "0.1.0",
        description: str = "",
        cors: CORSConfig | None | object = _DEFAULT_CORS,
        install_request_id: bool = True,
        request_id_header: str = REQUEST_ID_HEADER,
        request_id_factory: Callable[[], str] | None = None,
        install_access_log: bool = True,
        install_exception_handlers: bool = True,
        install_health: bool = True,
        install_discovery: bool = True,
        service_name: str | None = None,
        settings: Any | None = None,
        mesh: bool | None = None,
        rate_limit: RateLimitConfig | bool | None = None,
        settings_loader: Callable[[], Any] | None = None,
        observability: ObservabilityConfig | None = None,
        **fastapi_kwargs: Any,
    ) -> None:
        # Allow services to call run_check_config_and_exit_if_requested() before
        # heavy module imports happen. Ideally callers do this at the top of
        # main.py, but doing it here is a safety net.
        if settings_loader is not None:
            maybe_check_config_and_exit(settings_loader)

        self._user_lifespan = fastapi_kwargs.pop("lifespan", None)
        self._sdk_hooks: list[LifespanHook] = []
        self._user_hooks: list[LifespanHook] = []
        self._readiness_probes: list[ReadinessProbe] = []
        self.settings = settings
        self.service_name = service_name or getattr(settings, "service_name", None)

        super().__init__(
            title=title,
            version=version,
            description=description,
            lifespan=self._compose_lifespan,
            **fastapi_kwargs,
        )

        # CORS first -> outermost -> handles preflight before auth.
        # `cors=None` opts out; `cors=CORSConfig(...)` overrides; default is permissive.
        if cors is self._DEFAULT_CORS:
            install_cors(self, CORSConfig.permissive())
        elif cors is not None:
            assert isinstance(cors, CORSConfig)
            install_cors(self, cors)

        if install_request_id:
            request_context_kwargs: dict[str, Any] = {"header": request_id_header}
            if request_id_factory is not None:
                request_context_kwargs["request_id_factory"] = request_id_factory
            self.add_middleware(RequestContextMiddleware, **request_context_kwargs)

        if install_access_log:
            self.add_middleware(AccessLogMiddleware)

        if mesh:
            self._install_mesh()

        if install_exception_handlers:
            register_exception_handlers(self)

        if install_health:
            self.include_router(make_health_router(probes=self._readiness_probes))

        if install_discovery:
            self._sdk_hooks.append(discovery_setup_hook)

        # Observability (metrics + logging; no tracing) is default-on.
        # ObservabilityConfig.from_env() picks up ENVIRONMENT / LOG_FORMAT /
        # CAIRNLY_OBSERVABILITY.
        install_observability(self, observability or ObservabilityConfig.from_env())

        if rate_limit is not None and rate_limit is not False:
            cfg = rate_limit if isinstance(rate_limit, RateLimitConfig) else RateLimitConfig()
            self._limiter = install_rate_limiting(self, cfg)

    # ------------------------------------------------------------------ auth

    def _install_mesh(self) -> None:
        from cairnly_sdk.mesh import MeshContextMiddleware

        secret = getattr(self.settings, "cairnly_mesh_secret", None)
        if not secret:
            raise ValueError("CairnlyService(mesh=True) requires settings.cairnly_mesh_secret / CAIRNLY_MESH_SECRET")
        self.add_middleware(MeshContextMiddleware, secret=secret)

    # -------------------------------------------------------- lifespan API

    def lifespan_hook(self, hook: LifespanHook) -> LifespanHook:
        """Register an `@asynccontextmanager` startup/shutdown stage.

        Decorator form. The hook runs after SDK setup; teardown reverses.
        """
        self._user_hooks.append(hook)
        return hook

    def add_lifespan_hook(self, hook: LifespanHook) -> None:
        """Method form of :meth:`lifespan_hook`."""
        self._user_hooks.append(hook)

    def _compose_lifespan(self, app: FastAPI) -> AbstractAsyncContextManager[None]:
        return compose(self._sdk_hooks, self._user_hooks, self._user_lifespan)(app)

    # -------------------------------------------------------- readiness API

    def readiness_probe(self, probe: ReadinessProbe) -> ReadinessProbe:
        """Register a `() -> bool | dict` readiness check (decorator form)."""
        self._readiness_probes.append(probe)
        return probe

    def add_readiness_probe(self, probe: ReadinessProbe) -> None:
        """Method form of :meth:`readiness_probe`."""
        self._readiness_probes.append(probe)

    # ------------------------------------------------------ rate limit API

    @property
    def limiter(self):
        """The ``slowapi.Limiter`` if rate limiting was enabled, else None."""
        return getattr(self, "_limiter", None)

    # -------------------------------------------------------- discovery API

    @property
    def locator(self) -> ServiceLocator | None:
        return getattr(self.state, "locator", None)

    async def prefetch(self, *names: str) -> None:
        """Pre-warm the default ``ServiceLocator`` for given service names.

        Call inside a lifespan hook when you want fast-fail at startup if a
        dependency is missing from the registry.
        """
        from cairnly_sdk.discovery import ServiceLocator, get_default_locator  # noqa: F401
        from cairnly_sdk.discovery.errors import ServiceNotFound

        locator: ServiceLocator | None = self.locator or get_default_locator()
        if locator is None:  # pragma: no cover - default builder is lazy
            raise RuntimeError("no ServiceLocator configured (install_discovery=False?)")
        resolved = await locator.prefetch(names) if names else await locator.prefetch()
        if names:
            missing = [n for n in names if n not in resolved]
            if missing:
                available = sorted(resolved.keys())
                raise ServiceNotFound(
                    name=missing[0],
                    reason=f"missing {missing}; available={available}",
                )

    # ------------------------------------------------------- check-config

    @staticmethod
    def run_check_config_and_exit_if_requested(
        get_settings: Callable[[], Any],
        *,
        argv: list[str] | None = None,
    ) -> None:
        """Convenience: forward to ``runner.maybe_check_config_and_exit``."""
        maybe_check_config_and_exit(get_settings, argv=argv)


__all__ = ["CairnlyService"]
