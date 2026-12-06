"""Error envelope normalization for the runtime HTTP API."""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, Any

import structlog
from fastapi import FastAPI, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from local_runtime.gateway.proxy import GatewayProxyError
from local_runtime.llm.registry import LlmRegistryError
from local_runtime.network import errors as http_errors

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from starlette.responses import Response

logger = structlog.get_logger(__name__)

REQUEST_ID_HEADER = "X-Request-ID"


def _envelope(
    *,
    code: str,
    message: str,
    request_id: str,
    details: Any | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "code": code,
        "message": message,
        "request_id": request_id,
    }
    if details is not None:
        body["details"] = details
    return body


def _get_request_id(request: Request) -> str:
    rid = getattr(request.state, "request_id", None)
    if isinstance(rid, str) and rid:
        return rid
    return uuid.uuid4().hex


def install_error_handlers(app: FastAPI) -> None:
    """Install request_id middleware + exception handlers on a FastAPI app."""

    @app.middleware("http")
    async def request_id_middleware(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        rid = uuid.uuid4().hex
        request.state.request_id = rid
        structlog.contextvars.bind_contextvars(request_id=rid)
        try:
            response = await call_next(request)
        finally:
            structlog.contextvars.unbind_contextvars("request_id")
        response.headers[REQUEST_ID_HEADER] = rid
        return response

    @app.exception_handler(StarletteHTTPException)
    async def http_exception_handler(
        request: Request, exc: StarletteHTTPException
    ) -> JSONResponse:
        rid = _get_request_id(request)
        code_map = {
            400: "bad_request",
            401: "unauthorized",
            403: "forbidden",
            404: "not_found",
            409: "conflict",
            422: "unprocessable_entity",
            429: "rate_limited",
            500: "internal_error",
            502: "bad_gateway",
            503: "service_unavailable",
            504: "gateway_timeout",
        }
        code = code_map.get(exc.status_code, "http_error")
        message = exc.detail if isinstance(exc.detail, str) else "Request failed"
        if isinstance(exc.detail, dict):
            detail_code = exc.detail.get("code")
            detail_message = exc.detail.get("message")
            if isinstance(detail_code, str) and isinstance(detail_message, str):
                # Domain routers intentionally raise bounded structured
                # failures. Preserve their stable contract at the top level
                # while retaining the original detail for compatibility.
                code = detail_code
                message = detail_message
        body = _envelope(
            code=code,
            message=message,
            request_id=rid,
            details=exc.detail if not isinstance(exc.detail, str) else None,
        )
        return JSONResponse(
            status_code=exc.status_code,
            content=body,
            headers={REQUEST_ID_HEADER: rid},
        )

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        rid = _get_request_id(request)
        body = _envelope(
            code="validation_error",
            message="Request validation failed",
            request_id=rid,
            details=jsonable_encoder(exc.errors()),
        )
        return JSONResponse(
            status_code=422,
            content=body,
            headers={REQUEST_ID_HEADER: rid},
        )

    @app.exception_handler(GatewayProxyError)
    async def gateway_proxy_exception_handler(
        request: Request, exc: GatewayProxyError
    ) -> JSONResponse:
        rid = _get_request_id(request)
        logger.warning(
            "Gateway transport error",
            code=exc.code,
            method=exc.method,
            url=exc.url,
            status_code=exc.status_code,
        )
        body = _envelope(
            code=exc.code,
            message=exc.message,
            request_id=rid,
            details={
                "method": exc.method,
                "url": exc.url,
            },
        )
        return JSONResponse(
            status_code=exc.status_code,
            content=body,
            headers={REQUEST_ID_HEADER: rid},
        )

    @app.exception_handler(LlmRegistryError)
    async def llm_registry_exception_handler(
        request: Request, exc: LlmRegistryError
    ) -> JSONResponse:
        # Catalog reads can surface a typed outage (e.g. Incognito access that
        # cannot be checked) from any model-listing route; keep its status and
        # code instead of reporting an internal error.
        return await http_exception_handler(
            # FastAPI's subclass takes a structured detail; the handler treats it the same.
            request, HTTPException(exc.status_code, detail=exc.http_detail())
        )

    async def httpx_status_exception_handler(request: Request, exc: Exception) -> JSONResponse:
        assert isinstance(exc, http_errors.HTTPStatusError)
        rid = _get_request_id(request)
        upstream_status = exc.response.status_code
        if upstream_status in (401, 403):
            our_status = upstream_status
            code = "upstream_unauthorized" if upstream_status == 401 else "upstream_forbidden"
        elif upstream_status == 504:
            our_status = 504
            code = "upstream_timeout"
        else:
            our_status = 502
            code = "upstream_error"
        message = f"Upstream request failed: {upstream_status}"
        logger.warning(
            "Upstream HTTP error",
            upstream_status=upstream_status,
            url=str(exc.request.url) if exc.request else None,
        )
        body = _envelope(
            code=code,
            message=message,
            request_id=rid,
            details={"upstream_status": upstream_status},
        )
        return JSONResponse(
            status_code=our_status,
            content=body,
            headers={REQUEST_ID_HEADER: rid},
        )

    # An upstream status error escaping a route may be httpx2's (our clients)
    # or httpx's (cairnly_sdk); both get the same envelope.
    for status_error in http_errors.HTTPStatusError:
        app.add_exception_handler(status_error, httpx_status_exception_handler)

    def _fs_response(request: Request, status: int, code: str, exc: Exception) -> JSONResponse:
        rid = _get_request_id(request)
        body = _envelope(code=code, message=str(exc), request_id=rid)
        return JSONResponse(status_code=status, content=body, headers={REQUEST_ID_HEADER: rid})

    @app.exception_handler(FileNotFoundError)
    async def file_not_found_handler(request: Request, exc: FileNotFoundError) -> JSONResponse:
        return _fs_response(request, 404, "not_found", exc)

    @app.exception_handler(NotADirectoryError)
    async def not_a_directory_handler(request: Request, exc: NotADirectoryError) -> JSONResponse:
        return _fs_response(request, 400, "bad_request", exc)

    @app.exception_handler(PermissionError)
    async def permission_error_handler(request: Request, exc: PermissionError) -> JSONResponse:
        return _fs_response(request, 403, "forbidden", exc)

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(
        request: Request, exc: Exception
    ) -> JSONResponse:
        rid = _get_request_id(request)
        logger.error(
            "Unhandled exception in request",
            error=str(exc),
            exc_info=True,
        )
        body = _envelope(
            code="internal_error",
            message="An internal error occurred. Check the runtime log with this request_id.",
            request_id=rid,
        )
        return JSONResponse(
            status_code=500,
            content=body,
            headers={REQUEST_ID_HEADER: rid},
        )
