from __future__ import annotations

import base64
import json

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from cairnly_sdk.app import CairnlyService
from cairnly_sdk.mesh import (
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
    spoofed["X-Cairnly-Mesh-User-Id"] = "u_2"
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
        "X-Cairnly-Mesh-User-Id",
        "X-Cairnly-Mesh-User-Email",
        "X-Cairnly-Mesh-User-Name",
        "X-Cairnly-Mesh-Team-Id",
        "X-Cairnly-Mesh-Session-Id",
    ):
        headers[key].encode("ascii")
    assert headers["X-Cairnly-Mesh-User-Id"] == "737f7agc"
    assert headers["X-Cairnly-Mesh-User-Email"] == "alice@example.com"
    assert headers["X-Cairnly-Mesh-User-Name"] != "钱霖"
    assert headers["X-Cairnly-Mesh-Team-Id"] == "13132132770f1740"
    assert headers["X-Cairnly-Mesh-Session-Id"] != "session_中文"

    identity = verify_mesh_headers(headers, secret="mesh-secret")
    assert identity.user_id == "737f7agc"
    assert identity.email == "alice@example.com"
    assert identity.name == "钱霖"
    assert identity.roles == ("user",)
    assert identity.team_id == "13132132770f1740"
    assert identity.session_id == "session_中文"

    spoofed = dict(headers)
    spoofed["X-Cairnly-Mesh-User-Name"] = "钱霖"
    with pytest.raises(MeshAuthError, match="Invalid mesh signature"):
        verify_mesh_headers(spoofed, secret="mesh-secret")


def test_mesh_headers_accept_legacy_raw_identity_values() -> None:
    headers = {
        "X-Cairnly-Mesh-Actor-Type": "user",
        "X-Cairnly-Mesh-Service": "api-gateway",
        "X-Cairnly-Mesh-User-Id": "u_1",
        "X-Cairnly-Mesh-User-Email": "user@example.com",
        "X-Cairnly-Mesh-User-Name": "User One",
        "X-Cairnly-Mesh-Timestamp": "1700000000",
        "X-Cairnly-Mesh-Nonce": "nonce",
    }
    from cairnly_sdk.mesh.signing import _sign

    headers["X-Cairnly-Mesh-Signature"] = _sign("mesh-secret", headers)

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
        "X-Cairnly-Mesh-Actor-Type": "user",
        "X-Cairnly-Mesh-Service": "kong",
        "X-Cairnly-Mesh-User-Id": kong_identity_value("737f7agc"),
        "X-Cairnly-Mesh-User-Email": kong_identity_value("alice@example.com"),
        "X-Cairnly-Mesh-User-Name": kong_identity_value("钱霖"),
        "X-Cairnly-Mesh-Team-Id": kong_identity_value("13132132770f1740"),
        "X-Cairnly-Mesh-Session-Id": kong_identity_value("session_中文"),
        "X-Cairnly-Mesh-Timestamp": "1700000000",
        "X-Cairnly-Mesh-Nonce": "nonce",
    }
    from cairnly_sdk.mesh.signing import _sign

    headers["X-Cairnly-Mesh-Signature"] = _sign("mesh-secret", headers)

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
    app = CairnlyService(title="MeshStateTest", install_discovery=False)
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
