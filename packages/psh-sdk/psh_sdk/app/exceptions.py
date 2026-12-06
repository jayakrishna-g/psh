"""Standard domain-error hierarchy and FastAPI exception handlers.

The envelope is nested and stable so consumers can rely on it across services::

    {
        "error": {
            "code": "NotFoundError",
            "message": "Chat 123 not found",
            "details": {"chat_id": "123"},
            "request_id": "abc-..."
        }
    }
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any

import structlog
from fastapi import HTTPException, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from .middleware import REQUEST_ID_STATE_ATTR

logger = structlog.get_logger(__name__)

ERROR_SCHEMA_VERSION = 1


class ErrorBody(BaseModel):
    code: str
    message: str
    details: dict[str, Any] = {}
    request_id: str | None = None


class ErrorEnvelope(BaseModel):
    error: ErrorBody


class DomainError(Exception):
    """Base for all domain errors. Subclasses set their default ``status_code``."""

    status_code: int = status.HTTP_500_INTERNAL_SERVER_ERROR

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        error_code: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        if status_code is not None:
            self.status_code = status_code
        self.error_code = error_code or self.__class__.__name__
        self.details = details or {}


class NotFoundError(DomainError):
    status_code = status.HTTP_404_NOT_FOUND


class ValidationError(DomainError):
    status_code = status.HTTP_400_BAD_REQUEST


class ConflictError(DomainError):
    status_code = status.HTTP_409_CONFLICT


class AuthorizationError(DomainError):
    status_code = status.HTTP_403_FORBIDDEN


class ServiceUnavailableError(DomainError):
    status_code = status.HTTP_503_SERVICE_UNAVAILABLE


class TimeoutError(DomainError):  # noqa: A001 - intentional shadow for HTTP semantics
    status_code = status.HTTP_504_GATEWAY_TIMEOUT


def _request_id(request: Request) -> str | None:
    return getattr(request.state, REQUEST_ID_STATE_ATTR, None)


def _envelope(
    request: Request,
    *,
    status_code: int,
    code: str,
    message: str,
    details: dict[str, Any] | None,
    headers: Mapping[str, str] | None = None,
) -> JSONResponse:
    body = ErrorEnvelope(
        error=ErrorBody(
            code=code,
            message=message,
            details=details or {},
            request_id=_request_id(request),
        ),
    )
    return JSONResponse(
        status_code=status_code,
        content=body.model_dump(mode="json"),
        headers=dict(headers) if headers else None,
    )


async def domain_error_handler(request: Request, exc: DomainError) -> JSONResponse:
    return _envelope(
        request,
        status_code=exc.status_code,
        code=exc.error_code,
        message=exc.message,
        details=exc.details,
    )


async def http_exception_handler(request: Request, exc: HTTPException) -> JSONResponse:
    details: dict[str, Any] = {}
    message: str
    if isinstance(exc.detail, dict):
        details = exc.detail
        message = str(exc.detail.get("message") or "Request failed")
    elif isinstance(exc.detail, str):
        message = exc.detail
    else:
        message = str(exc.detail)
    return _envelope(
        request,
        status_code=exc.status_code,
        code="HTTPException",
        message=message,
        details=details,
        headers=exc.headers,
    )


async def validation_exception_handler(
    request: Request,
    exc: RequestValidationError,
) -> JSONResponse:
    return _envelope(
        request,
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        code="RequestValidationError",
        message="Request validation failed",
        details={"errors": _serializable_errors(exc)},
    )


def _serializable_errors(exc: RequestValidationError) -> list[Any]:
    """`exc.errors()`, with the parts that cannot be JSON-encoded stringified.

    A validator that raises `ValueError` puts the exception *instance* in the
    error's `ctx`, and encoding that fails. The failure lands in
    `unhandled_exception_handler`, so the response is a 500 -- the caller is
    told the server broke when in fact they sent a bad value, and the message
    explaining which value never reaches them.

    Only validators raising `ValueError` hit this; a plain type mismatch has no
    `ctx` and encodes cleanly, which is why this went unnoticed. `default=str`
    keeps `msg` (it already carries the validator's text) and renders anything
    unencodable as its `repr` rather than dropping the error entirely.
    """

    errors = exc.errors()
    try:
        return json.loads(json.dumps(errors, default=str))
    except (TypeError, ValueError):  # pragma: no cover - defensive
        # Never let error reporting be the thing that fails the request.
        return [{"msg": str(error)} for error in errors]


async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    logger.error(
        "unhandled exception",
        request_id=_request_id(request),
        method=request.method,
        path=request.url.path,
        error=str(exc),
        exc_info=True,
    )
    return _envelope(
        request,
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        code="InternalServerError",
        message="Internal server error",
        details={},
    )


def register_exception_handlers(app: Any) -> None:
    """Register the four standard handlers in the right order."""
    app.add_exception_handler(DomainError, domain_error_handler)
    app.add_exception_handler(HTTPException, http_exception_handler)
    app.add_exception_handler(RequestValidationError, validation_exception_handler)
    app.add_exception_handler(Exception, unhandled_exception_handler)


__all__ = [
    "ERROR_SCHEMA_VERSION",
    "AuthorizationError",
    "ConflictError",
    "DomainError",
    "ErrorBody",
    "ErrorEnvelope",
    "NotFoundError",
    "ServiceUnavailableError",
    "TimeoutError",
    "ValidationError",
    "domain_error_handler",
    "http_exception_handler",
    "register_exception_handlers",
    "unhandled_exception_handler",
    "validation_exception_handler",
]
