"""Optional rate limiting for ``CairnlyService``.

Wraps SlowAPI (which wraps limits/flask-limiter) to provide per-route
rate limiting backed by Redis in production and in-memory for dev/test.

Usage via constructor::

    app = CairnlyService(..., rate_limit=RateLimitConfig(storage_uri=redis_url))

Or standalone::

    from cairnly_sdk.app.rate_limit import RateLimitConfig, install_rate_limiting

    limiter = install_rate_limiting(app, RateLimitConfig())

Per-route limits are applied via the returned ``Limiter`` instance::

    @app.limiter.limit("10/minute", key_func=my_key_func)
    @router.post("/oauth/token")
    async def token_endpoint(...): ...
"""

from __future__ import annotations

import os
from dataclasses import dataclass

from fastapi import FastAPI, Request
from starlette.responses import JSONResponse


@dataclass
class RateLimitConfig:
    storage_uri: str | None = None
    default_limit: str = "100/minute"
    headers_enabled: bool = False


def install_rate_limiting(
    app: FastAPI,
    config: RateLimitConfig | None = None,
    *,
    limiter: Limiter | None = None,  # noqa: F821
) -> Limiter:  # noqa: F821
    """Install SlowAPI middleware and 429 exception handler.

    If ``limiter`` is provided, it is used directly (useful when routes already
    decorate with a module-level Limiter). Otherwise a new Limiter is created
    from ``config``.

    Returns the ``Limiter`` for per-route decorator usage.
    """
    from slowapi import Limiter
    from slowapi.errors import RateLimitExceeded
    from slowapi.middleware import SlowAPIMiddleware
    from slowapi.util import get_remote_address

    if limiter is None:
        config = config or RateLimitConfig()
        storage = config.storage_uri or os.environ.get("REDIS_URL", "memory://")
        limiter = Limiter(
            key_func=get_remote_address,
            storage_uri=storage,
            default_limits=[config.default_limit] if config.default_limit else [],
            headers_enabled=config.headers_enabled,
        )

    app.state.limiter = limiter
    app.add_middleware(SlowAPIMiddleware)
    app.add_exception_handler(RateLimitExceeded, _handle_rate_limit_exceeded)
    return limiter


def _handle_rate_limit_exceeded(request: Request, exc: Exception) -> JSONResponse:
    from slowapi.errors import RateLimitExceeded

    assert isinstance(exc, RateLimitExceeded)
    return JSONResponse(
        status_code=429,
        content={
            "error": "rate_limit_exceeded",
            "message": f"Rate limit exceeded: {exc.detail}",
        },
    )
