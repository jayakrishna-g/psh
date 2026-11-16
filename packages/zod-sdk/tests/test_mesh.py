from __future__ import annotations

import base64
import json

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from zod_sdk.app import ZodService
from zod_sdk.mesh import (
    MeshAuthError,
    MeshIdentity,
    MeshUserStateMiddleware,
    build_mesh_headers,
    verify_mesh_headers,
)


def test_mesh_headers_round_trip_and_reject_spoofing() -> None:
    headers = build_mesh_headers(
        secret="mesh-secret",
        service_name="api-gateway",
        actor=MeshIdentity(
            actor_type="user",
            user_id="u_1",
            email="user@example.com",
            roles=("user", "admin"),
        ),
    )

    identity = verify_mesh_headers(headers, secret="mesh-secret")
    assert identity.actor_type == "user"
    assert identity.user_id == "u_1"
    assert identity.email == "user@example.com"
    assert identity.roles == ("user", "admin")

    spoofed = dict(headers)
    spoofed["X-Zod-Mesh-User-Id"] = "u_2"
    with pytest.raises(MeshAuthError, match="Invalid mesh signature"):
        verify_mesh_headers(spoofed, secret="mesh-secret")


def test_mesh_headers_encode_unicode_identity_values() -> None:
    headers = build_mesh_headers(
        secret="mesh-secret",
        service_name="api-gateway",
        actor=MeshIdentity(
            actor_type="user",
            user_id="737f7agc",
            email="alice@example.com",
            name="钱霖",
            roles=("user",),
            team_id="13132132770f1740",
            session_id="session_中文",
        ),
    )

    for key in (
        "X-Zod-Mesh-User-Id",
        "X-Zod-Mesh-User-Email",
        "X-Zod-Mesh-User-Name",
        "X-Zod-Mesh-Team-Id",
        "X-Zod-Mesh-Session-Id",
    ):
        headers[key].encode("ascii")
    assert headers["X-Zod-Mesh-User-Id"] == "737f7agc"
    assert headers["X-Zod-Mesh-User-Email"] == "alice@example.com"
    assert headers["X-Zod-Mesh-User-Name"] != "钱霖"
    assert headers["X-Zod-Mesh-Team-Id"] == "13132132770f1740"
    assert headers["X-Zod-Mesh-Session-Id"] != "session_中文"

    identity = verify_mesh_headers(headers, secret="mesh-secret")
    assert identity.user_id == "737f7agc"
    assert identity.email == "alice@example.com"
    assert identity.name == "钱霖"
    assert identity.roles == ("user",)
    assert identity.team_id == "13132132770f1740"
    assert identity.session_id == "session_中文"

    spoofed = dict(headers)
    spoofed["X-Zod-Mesh-User-Name"] = "钱霖"
    with pytest.raises(MeshAuthError, match="Invalid mesh signature"):
        verify_mesh_headers(spoofed, secret="mesh-secret")


def test_mesh_headers_accept_legacy_raw_identity_values() -> None:
    headers = {
        "X-Zod-Mesh-Actor-Type": "user",
        "X-Zod-Mesh-Service": "api-gateway",
        "X-Zod-Mesh-User-Id": "u_1",
        "X-Zod-Mesh-User-Email": "user@example.com",
        "X-Zod-Mesh-User-Name": "User One",
        "X-Zod-Mesh-Timestamp": "1700000000",
        "X-Zod-Mesh-Nonce": "nonce",
    }
    from zod_sdk.mesh.signing import _sign

    headers["X-Zod-Mesh-Signature"] = _sign("mesh-secret", headers)

    identity = verify_mesh_headers(
        headers,
        secret="mesh-secret",
        max_age_seconds=10_000_000_000,
    )
    assert identity.user_id == "u_1"
    assert identity.email == "user@example.com"
    assert identity.name == "User One"


def test_mesh_headers_accept_kong_utf8_json_identity_values() -> None:
    def kong_identity_value(value: str) -> str:
        raw = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")

    headers = {
        "X-Zod-Mesh-Actor-Type": "user",
        "X-Zod-Mesh-Service": "kong",
        "X-Zod-Mesh-User-Id": kong_identity_value("737f7agc"),
        "X-Zod-Mesh-User-Email": kong_identity_value("alice@example.com"),
        "X-Zod-Mesh-User-Name": kong_identity_value("钱霖"),
        "X-Zod-Mesh-Team-Id": kong_identity_value("13132132770f1740"),
        "X-Zod-Mesh-Session-Id": kong_identity_value("session_中文"),
        "X-Zod-Mesh-Timestamp": "1700000000",
        "X-Zod-Mesh-Nonce": "nonce",
    }
    from zod_sdk.mesh.signing import _sign

    headers["X-Zod-Mesh-Signature"] = _sign("mesh-secret", headers)

    identity = verify_mesh_headers(
        headers,
        secret="mesh-secret",
        max_age_seconds=10_000_000_000,
    )
    assert identity.user_id == "737f7agc"
    assert identity.email == "alice@example.com"
    assert identity.name == "钱霖"
    assert identity.team_id == "13132132770f1740"
    assert identity.session_id == "session_中文"


def test_mesh_user_state_middleware_requires_signed_user_context() -> None:
    app = ZodService(title="MeshStateTest", install_discovery=False)
    app.add_middleware(MeshUserStateMiddleware, secret="mesh-secret")

    @app.get("/mcp/tool")
    async def protected(request: Request):
        return {
            "user_id": request.state.user_id,
            "email": request.state.authenticated_user_email,
            "auth_method": request.state.auth_method,
        }

    client = TestClient(app)
    assert client.get("/health").status_code == 200
    assert client.get("/mcp/tool").status_code == 401

    headers = build_mesh_headers(
        secret="mesh-secret",
        service_name="api-gateway",
        actor=MeshIdentity(
            actor_type="user",
            user_id="u_1",
            email="user@example.com",
        ),
    )
    response = client.get("/mcp/tool", headers=headers)

    assert response.status_code == 200
    assert response.json() == {
        "user_id": "u_1",
        "email": "user@example.com",
        "auth_method": "mesh",
    }
