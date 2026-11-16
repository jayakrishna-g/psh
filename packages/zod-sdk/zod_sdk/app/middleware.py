"""Request-context and access-log middleware shared by every Zod service."""

from __future__ import annotations

import time
import uuid
from collections.abc import Callable, Mapping

import structlog
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import Response

logger = structlog.get_logger(__name__)

REQUEST_ID_HEADER = "X-Request-ID"
ZOD_REQUEST_ID_HEADER = "X-Zod-Request-Id"
TRACE_ID_HEADER = "X-Trace-ID"
REQUEST_ID_STATE_ATTR = "zod_request_id"
TRACE_ID_STATE_ATTR = "zod_trace_id"


def _new_request_id() -> str:
    return uuid.uuid4().hex


def trace_id_from_traceparent(traceparent: str | None) -> str | None:
    """Return the W3C trace id from a ``traceparent`` header, if valid."""
    if not traceparent:
        return None
    parts = traceparent.strip().split("-")
    if len(parts) < 4:
        return None
    trace_id = parts[1].lower()
    if len(trace_id) != 32 or trace_id == "0" * 32:
        return None
    if any(ch not in "0123456789abcdef" for ch in trace_id):
        return None
    return trace_id


def trace_id_from_headers(headers: Mapping[str, str]) -> str | None:
    """Extract the inbound W3C trace id from request headers."""
    return trace_id_from_traceparent(
        headers.get("traceparent")
        or headers.get("Traceparent")
        or headers.get("TraceParent")
    )


def traceparent_from_trace_id(trace_id: str | None, *, span_id: str = "0000000000000001") -> str | None:
    """Build a sampled W3C ``traceparent`` header from a 32-char hex trace id."""
    if not trace_id:
        return None
    normalized_trace_id = trace_id.lower()
    normalized_span_id = span_id.lower()
    if len(normalized_trace_id) != 32 or normalized_trace_id == "0" * 32:
        return None
    if any(ch not in "0123456789abcdef" for ch in normalized_trace_id):
        return None
    if len(normalized_span_id) != 16 or normalized_span_id == "0" * 16:
        return None
    if any(ch not in "0123456789abcdef" for ch in normalized_span_id):
        return None
    return f"00-{normalized_trace_id}-{normalized_span_id}-01"


def current_otel_trace_id() -> str | None:
    """Return the active OTel trace id, if this code is inside a span."""
    try:
        from opentelemetry import trace
    except ImportError:  # pragma: no cover - dep in core images
        return None

    span = trace.get_current_span()
    if span is None:
        return None
    ctx = span.get_span_context()
    if not ctx or not ctx.is_valid:
        return None
    return format(ctx.trace_id, "032x")


class RequestContextMiddleware(BaseHTTPMiddleware):
    """Attach request/trace context and bind it to structlog contextvars.

    Round-trips ``X-Request-ID`` (preserves caller's id when present) and clears
    contextvars in ``finally`` so they don't leak across requests on the same
    asyncio task. ``X-Trace-ID`` mirrors the active OTel trace when available,
    or the inbound W3C ``traceparent`` header when this middleware is outside
    the OTel span.
    """

    def __init__(
        self,
        app,
        *,
        header: str = REQUEST_ID_HEADER,
        request_id_factory: Callable[[], str] = _new_request_id,
    ) -> None:
        super().__init__(app)
        self._header = header
        self._request_id_factory = request_id_factory

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        request_id = (
            request.headers.get(self._header)
            or request.headers.get(ZOD_REQUEST_ID_HEADER)
            or self._request_id_factory()
        )
        trace_id = current_otel_trace_id() or trace_id_from_headers(request.headers)
        setattr(request.state, REQUEST_ID_STATE_ATTR, request_id)
        setattr(request.state, TRACE_ID_STATE_ATTR, trace_id)
        context: dict[str, str] = {"request_id": request_id}
        if trace_id:
            context["trace_id"] = trace_id
        structlog.contextvars.bind_contextvars(**context)
        try:
            response = await call_next(request)
        finally:
            structlog.contextvars.clear_contextvars()
        response.headers.setdefault(self._header, request_id)
        trace_id = trace_id or current_otel_trace_id()
        if trace_id:
            setattr(request.state, TRACE_ID_STATE_ATTR, trace_id)
            response.headers.setdefault(TRACE_ID_HEADER, trace_id)
        return response


class AccessLogMiddleware(BaseHTTPMiddleware):
    """Structured access log emitted at request completion.

    Pulls ``request_id`` from ``request.state`` (set by
    :class:`RequestContextMiddleware`) explicitly, since this middleware wraps
    that one and the structlog contextvar has been cleared by the time we log.
    """

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        started_at = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception:
            duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
            logger.exception(
                "request failed",
                request_id=getattr(request.state, REQUEST_ID_STATE_ATTR, None),
                trace_id=(
                    getattr(request.state, TRACE_ID_STATE_ATTR, None)
                    or current_otel_trace_id()
                ),
                method=request.method,
                path=request.url.path,
                duration_ms=duration_ms,
            )
            raise
        duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
        logger.info(
            "request completed",
            request_id=getattr(request.state, REQUEST_ID_STATE_ATTR, None),
            trace_id=(
                getattr(request.state, TRACE_ID_STATE_ATTR, None)
                or current_otel_trace_id()
            ),
            method=request.method,
            path=request.url.path,
            status_code=response.status_code,
            duration_ms=duration_ms,
        )
        return response


__all__ = [
    "REQUEST_ID_HEADER",
    "REQUEST_ID_STATE_ATTR",
    "TRACE_ID_HEADER",
    "TRACE_ID_STATE_ATTR",
    "ZOD_REQUEST_ID_HEADER",
    "AccessLogMiddleware",
    "RequestContextMiddleware",
    "current_otel_trace_id",
    "trace_id_from_headers",
    "trace_id_from_traceparent",
    "traceparent_from_trace_id",
]
