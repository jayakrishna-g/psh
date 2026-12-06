"""Standard error envelope shape for every exception path."""

from __future__ import annotations

from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel

from cairnly_sdk.app import (
    AuthorizationError,
    ConflictError,
    DomainError,
    NotFoundError,
    ServiceUnavailableError,
    TimeoutError,
    ValidationError,
    CairnlyService,
)


def _make_app() -> CairnlyService:
    app = CairnlyService(title="Errors")

    @app.get("/notfound")
    def notfound() -> None:
        raise NotFoundError("missing", details={"id": "x"})

    @app.get("/validation")
    def validation() -> None:
        raise ValidationError("bad input")

    @app.get("/conflict")
    def conflict() -> None:
        raise ConflictError("dup")

    @app.get("/forbidden")
    def forbidden() -> None:
        raise AuthorizationError("nope")

    @app.get("/down")
    def down() -> None:
        raise ServiceUnavailableError("flaky")

    @app.get("/slow")
    def slow() -> None:
        raise TimeoutError("slow")

    @app.get("/http")
    def http() -> None:
        raise HTTPException(status_code=418, detail="teapot")

    @app.get("/http_dict")
    def http_dict() -> None:
        raise HTTPException(
            status_code=400, detail={"message": "Custom dict", "field": "x"}
        )

    @app.get("/http_headers")
    def http_headers() -> None:
        raise HTTPException(
            status_code=401,
            detail="missing token",
            headers={"WWW-Authenticate": "Bearer"},
        )

    class Body(BaseModel):
        n: int

    @app.post("/validate")
    def validate(b: Body) -> Body:
        return b

    @app.get("/unhandled")
    def unhandled() -> None:
        raise RuntimeError("kaboom")

    @app.get("/custom")
    def custom() -> None:
        raise DomainError("custom", status_code=409, error_code="MyCode", details={"k": 1})

    return app


def test_envelope_shape() -> None:
    app = _make_app()
    client = TestClient(app, raise_server_exceptions=False)
    r = client.get("/notfound")
    assert r.status_code == 404
    body = r.json()
    assert set(body) == {"error"}
    assert set(body["error"]) == {"code", "message", "details", "request_id"}
    assert body["error"]["code"] == "NotFoundError"
    assert body["error"]["message"] == "missing"
    assert body["error"]["details"] == {"id": "x"}
    assert isinstance(body["error"]["request_id"], str)


def test_status_codes_per_subclass() -> None:
    app = _make_app()
    client = TestClient(app, raise_server_exceptions=False)
    cases = [
        ("/notfound", 404, "NotFoundError"),
        ("/validation", 400, "ValidationError"),
        ("/conflict", 409, "ConflictError"),
        ("/forbidden", 403, "AuthorizationError"),
        ("/down", 503, "ServiceUnavailableError"),
        ("/slow", 504, "TimeoutError"),
    ]
    for path, expected_status, expected_code in cases:
        r = client.get(path)
        assert r.status_code == expected_status, path
        assert r.json()["error"]["code"] == expected_code, path


def test_http_exception_envelope() -> None:
    app = _make_app()
    client = TestClient(app, raise_server_exceptions=False)
    r = client.get("/http")
    assert r.status_code == 418
    assert r.json()["error"]["code"] == "HTTPException"
    assert r.json()["error"]["message"] == "teapot"


def test_http_exception_with_dict_detail() -> None:
    app = _make_app()
    client = TestClient(app, raise_server_exceptions=False)
    r = client.get("/http_dict")
    assert r.status_code == 400
    body = r.json()["error"]
    assert body["code"] == "HTTPException"
    assert body["message"] == "Custom dict"
    assert body["details"] == {"message": "Custom dict", "field": "x"}


def test_http_exception_preserves_headers() -> None:
    app = _make_app()
    client = TestClient(app, raise_server_exceptions=False)
    r = client.get("/http_headers")
    assert r.status_code == 401
    assert r.headers["www-authenticate"] == "Bearer"
    assert r.json()["error"]["message"] == "missing token"


def test_request_validation_error() -> None:
    app = _make_app()
    client = TestClient(app, raise_server_exceptions=False)
    r = client.post("/validate", json={"n": "not-an-int"})
    assert r.status_code == 422
    body = r.json()["error"]
    assert body["code"] == "RequestValidationError"
    assert "errors" in body["details"]


def test_unhandled_exception_envelope() -> None:
    app = _make_app()
    client = TestClient(app, raise_server_exceptions=False)
    r = client.get("/unhandled")
    assert r.status_code == 500
    body = r.json()["error"]
    assert body["code"] == "InternalServerError"
    assert body["message"] == "Internal server error"


def test_custom_domain_error_overrides() -> None:
    app = _make_app()
    client = TestClient(app, raise_server_exceptions=False)
    r = client.get("/custom")
    assert r.status_code == 409
    body = r.json()["error"]
    assert body["code"] == "MyCode"
    assert body["details"] == {"k": 1}
