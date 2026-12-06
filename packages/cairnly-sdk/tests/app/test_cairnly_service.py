"""CairnlyService construction, middleware order, and basic request flow."""

from __future__ import annotations

import pytest
from fastapi import Depends
from fastapi.testclient import TestClient
from starlette.requests import Request

from cairnly_sdk.app import (
    REQUEST_ID_HEADER,
    TRACE_ID_HEADER,
    CAIRNLY_REQUEST_ID_HEADER,
    CORSConfig,
    CairnlyBaseSettings,
    CairnlyService,
)
from cairnly_sdk.mesh import MeshIdentity, build_mesh_headers, mesh


def test_traceparent_from_trace_id_builds_w3c_header() -> None:
    from cairnly_sdk.app.middleware import traceparent_from_trace_id

    assert traceparent_from_trace_id("4bf92f3577b34da6a3ce929d0e0e4736") == (
        "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000001-01"
    )


def test_traceparent_from_trace_id_rejects_invalid_ids() -> None:
    from cairnly_sdk.app.middleware import traceparent_from_trace_id

    assert traceparent_from_trace_id("not-a-trace-id") is None
    assert traceparent_from_trace_id("0" * 32) is None


def test_minimal_construction() -> None:
    app = CairnlyService(title="Minimal")
    assert app.title == "Minimal"
    assert app.version == "0.1.0"


def test_default_middleware_order() -> None:
    """Order in user_middleware (insert(0)): outermost-on-request first.

    Registered order in __init__: CORS, RequestContext, AccessLog ->
    user_middleware = [AccessLog, RequestContext, CORS] (each inserted at 0).
    """
    app = CairnlyService(title="MwOrder")
    names = [m.cls.__name__ for m in app.user_middleware]
    assert names == ["AccessLogMiddleware", "RequestContextMiddleware", "CORSMiddleware"]


def test_health_route_default() -> None:
    app = CairnlyService(title="Health")
    client = TestClient(app)
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}


def test_ready_default_no_probes() -> None:
    app = CairnlyService(title="Ready")
    client = TestClient(app)
    r = client.get("/ready")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["checks"] == {}


def test_request_id_round_trips() -> None:
    app = CairnlyService(title="RID")

    @app.get("/echo")
    def echo() -> dict[str, str]:
        return {"ok": "yes"}

    client = TestClient(app)
    r = client.get("/echo", headers={REQUEST_ID_HEADER: "caller-supplied"})
    assert r.headers.get(REQUEST_ID_HEADER) == "caller-supplied"

    r2 = client.get("/echo")
    rid = r2.headers.get(REQUEST_ID_HEADER)
    assert rid is not None and len(rid) > 0


def test_request_id_accepts_cairnly_mesh_request_id() -> None:
    app = CairnlyService(title="RID")

    @app.get("/echo")
    def echo() -> dict[str, str]:
        return {"ok": "yes"}

    client = TestClient(app)
    r = client.get("/echo", headers={CAIRNLY_REQUEST_ID_HEADER: "mesh-request-id"})
    assert r.headers.get(REQUEST_ID_HEADER) == "mesh-request-id"


def test_request_id_middleware_accepts_custom_header_and_factory() -> None:
    app = CairnlyService(
        title="CustomRID",
        request_id_header="X-Custom-Request-Id",
        request_id_factory=lambda: "custom-generated",
    )

    @app.get("/echo")
    def echo() -> dict[str, str]:
        return {"ok": "yes"}

    client = TestClient(app)
    generated = client.get("/echo")
    assert generated.headers["X-Custom-Request-Id"] == "custom-generated"

    supplied = client.get("/echo", headers={"X-Custom-Request-Id": "supplied"})
    assert supplied.headers["X-Custom-Request-Id"] == "supplied"


def test_request_id_in_state_for_handlers() -> None:
    app = CairnlyService(title="StateRID")

    @app.get("/me")
    def me(request: Request) -> dict[str, str]:
        from cairnly_sdk.app.middleware import REQUEST_ID_STATE_ATTR
        return {"rid": getattr(request.state, REQUEST_ID_STATE_ATTR)}

    client = TestClient(app)
    r = client.get("/me", headers={REQUEST_ID_HEADER: "abc"})
    assert r.json() == {"rid": "abc"}


def test_trace_id_round_trips_from_traceparent() -> None:
    app = CairnlyService(title="TraceHeader")
    trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"

    @app.get("/trace")
    def trace(request: Request) -> dict[str, str | None]:
        from cairnly_sdk.app.middleware import TRACE_ID_STATE_ATTR

        return {"trace_id": getattr(request.state, TRACE_ID_STATE_ATTR)}

    client = TestClient(app)
    response = client.get(
        "/trace",
        headers={"traceparent": f"00-{trace_id}-00f067aa0ba902b7-01"},
    )
    assert response.headers.get(TRACE_ID_HEADER) == trace_id
    assert response.json() == {"trace_id": trace_id}


def test_invalid_traceparent_does_not_set_trace_header() -> None:
    app = CairnlyService(title="InvalidTraceHeader")

    @app.get("/trace")
    def trace() -> dict[str, bool]:
        return {"ok": True}

    client = TestClient(app)
    response = client.get("/trace", headers={"traceparent": "invalid"})
    assert TRACE_ID_HEADER not in response.headers


def test_health_opt_out() -> None:
    app = CairnlyService(title="NoHealth", install_health=False)
    client = TestClient(app)
    r = client.get("/health")
    assert r.status_code == 404


def test_cors_opt_out_skips_middleware() -> None:
    app = CairnlyService(title="NoCors", cors=None)
    names = [m.cls.__name__ for m in app.user_middleware]
    assert "CORSMiddleware" not in names


def test_custom_cors() -> None:
    app = CairnlyService(
        title="CustomCors",
        cors=CORSConfig(allow_origins=["https://example.com"], allow_credentials=True),
    )
    names = [m.cls.__name__ for m in app.user_middleware]
    assert "CORSMiddleware" in names


def test_cors_rejects_wildcard_with_credentials() -> None:
    with pytest.raises(ValueError, match="requires explicit allow_origins"):
        CORSConfig(allow_origins=["*"], allow_credentials=True)


def test_cors_preflight_passes() -> None:
    app = CairnlyService(title="PreflightTest")

    @app.get("/x")
    def x() -> dict[str, str]:
        return {"ok": "yes"}

    client = TestClient(app)
    r = client.options(
        "/x",
        headers={
            "Origin": "https://example.com",
            "Access-Control-Request-Method": "GET",
        },
    )
    assert r.status_code == 200
    assert r.headers.get("access-control-allow-origin") == "*"
    assert "access-control-allow-credentials" not in r.headers


def test_router_mounting() -> None:
    from fastapi import APIRouter

    router = APIRouter(prefix="/api")

    @router.get("/items")
    def items() -> list[dict[str, int]]:
        return [{"id": 1}, {"id": 2}]

    app = CairnlyService(title="RouterTest")
    app.include_router(router)
    client = TestClient(app)
    r = client.get("/api/items")
    assert r.status_code == 200
    assert r.json() == [{"id": 1}, {"id": 2}]


class _ServiceSettings(CairnlyBaseSettings):
    service_name: str = "example-service"
    cairnly_mesh_secret: str = "mesh-secret"


def test_mesh_true_installs_sdk_mesh_from_settings() -> None:
    settings = _ServiceSettings(_env_file=None)  # type: ignore[call-arg]
    app = CairnlyService(
        title="MeshSettings",
        settings=settings,
        mesh=True,
        install_discovery=False,
    )

    @app.get("/actor")
    async def actor(identity: MeshIdentity = Depends(mesh.current_actor)) -> dict[str, str]:
        return {
            "type": identity.actor_type,
            "user": identity.user_id or "",
            "email": identity.email or "",
        }

    headers = build_mesh_headers(
        secret=settings.cairnly_mesh_secret,
        service_name="api-gateway",
        actor=MeshIdentity(
            actor_type="user",
            user_id="u_1",
            email="user@example.com",
        ),
    )
    response = TestClient(app).get("/actor", headers=headers)
    assert response.status_code == 200
    assert response.json() == {"type": "user", "user": "u_1", "email": "user@example.com"}


def test_mesh_true_requires_mesh_secret() -> None:
    settings = CairnlyBaseSettings(_env_file=None, service_name="missing-secret")
    with pytest.raises(ValueError, match="CAIRNLY_MESH_SECRET"):
        CairnlyService(
            title="MissingMeshSecret",
            settings=settings,
            mesh=True,
            install_discovery=False,
        )
