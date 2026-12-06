"""HMAC signing for first-party mesh actor context."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from collections.abc import Mapping
from typing import Any

from .context import MeshAuthError, MeshIdentity

MESH_HEADER_PREFIX = "x-cairnly-mesh-"
_SIGNATURE_HEADER = "x-cairnly-mesh-signature"
_TIMESTAMP_HEADER = "x-cairnly-mesh-timestamp"
_NONCE_HEADER = "x-cairnly-mesh-nonce"
_SIGNED_FIELDS = (
    "x-cairnly-mesh-actor-type",
    "x-cairnly-mesh-service",
    "x-cairnly-mesh-user-id",
    "x-cairnly-mesh-user-email",
    "x-cairnly-mesh-user-name",
    "x-cairnly-mesh-user-roles",
    "x-cairnly-mesh-team-id",
    "x-cairnly-mesh-session-id",
    _TIMESTAMP_HEADER,
    _NONCE_HEADER,
)


def _b64_json(value: Any) -> str:
    raw = json.dumps(value, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _unb64_json(value: str) -> Any:
    padded = value + "=" * (-len(value) % 4)
    return json.loads(base64.urlsafe_b64decode(padded))


def _identity_value(value: str | None) -> str:
    if not value:
        return ""
    normalized = str(value)
    try:
        normalized.encode("ascii")
    except UnicodeEncodeError:
        return _b64_json(normalized)
    if any(char in normalized for char in ("\r", "\n")):
        return _b64_json(normalized)
    return normalized


def _decode_identity_value(value: str | None) -> str | None:
    if not value:
        return None
    try:
        decoded = _unb64_json(value)
    except Exception:
        return value
    return decoded if isinstance(decoded, str) else value


def _canonical(headers: Mapping[str, str]) -> str:
    lower = {str(key).lower(): str(value) for key, value in headers.items()}
    return "\n".join(f"{field}:{lower.get(field, '')}" for field in _SIGNED_FIELDS)


def _sign(secret: str, headers: Mapping[str, str]) -> str:
    return hmac.new(secret.encode("utf-8"), _canonical(headers).encode("utf-8"), hashlib.sha256).hexdigest()


def _roles_value(roles: tuple[str, ...] | list[str]) -> str:
    return _b64_json([str(role) for role in roles])


def build_mesh_headers(
    *,
    secret: str,
    actor: MeshIdentity,
    service_name: str,
    request_id: str | None = None,
) -> dict[str, str]:
    """Build signed mesh headers for an outbound internal request."""

    if not secret:
        raise MeshAuthError("CAIRNLY_MESH_SECRET is required for mesh signing")
    headers: dict[str, str] = {
        "X-Cairnly-Mesh-Actor-Type": actor.actor_type,
        "X-Cairnly-Mesh-Service": service_name,
        "X-Cairnly-Mesh-Timestamp": str(int(time.time())),
        "X-Cairnly-Mesh-Nonce": secrets.token_urlsafe(16),
    }
    if actor.user_id:
        headers["X-Cairnly-Mesh-User-Id"] = _identity_value(actor.user_id)
    if actor.email:
        headers["X-Cairnly-Mesh-User-Email"] = _identity_value(actor.email)
    if actor.name:
        headers["X-Cairnly-Mesh-User-Name"] = _identity_value(actor.name)
    if actor.roles:
        headers["X-Cairnly-Mesh-User-Roles"] = _roles_value(actor.roles)
    if actor.team_id:
        headers["X-Cairnly-Mesh-Team-Id"] = _identity_value(actor.team_id)
    if actor.session_id:
        headers["X-Cairnly-Mesh-Session-Id"] = _identity_value(actor.session_id)
    if request_id:
        headers["X-Cairnly-Request-Id"] = request_id
    headers["X-Cairnly-Mesh-Signature"] = _sign(secret, headers)
    return headers


def strip_mesh_headers(headers: Mapping[str, str]) -> dict[str, str]:
    """Return headers without caller-supplied mesh actor context."""

    stripped: dict[str, str] = {}
    for key, value in headers.items():
        lowered = key.lower()
        if lowered.startswith(MESH_HEADER_PREFIX) or lowered.startswith("x-cairnly-actor-"):
            continue
        stripped[key] = value
    return stripped


def verify_mesh_headers(
    headers: Mapping[str, str],
    *,
    secret: str,
    max_age_seconds: int = 300,
) -> MeshIdentity:
    """Verify inbound mesh headers and return the trusted actor."""

    if not secret:
        raise MeshAuthError("CAIRNLY_MESH_SECRET is required for mesh verification")
    lower = {str(key).lower(): str(value) for key, value in headers.items()}
    signature = lower.get(_SIGNATURE_HEADER)
    if not signature:
        raise MeshAuthError("Missing mesh signature")
    expected = _sign(secret, lower)
    if not hmac.compare_digest(signature, expected):
        raise MeshAuthError("Invalid mesh signature")
    try:
        timestamp = int(lower.get(_TIMESTAMP_HEADER, "0"))
    except ValueError as exc:
        raise MeshAuthError("Invalid mesh timestamp") from exc
    if abs(int(time.time()) - timestamp) > max_age_seconds:
        raise MeshAuthError("Expired mesh signature")
    if not lower.get(_NONCE_HEADER):
        raise MeshAuthError("Missing mesh nonce")

    actor_type = lower.get("x-cairnly-mesh-actor-type")
    if actor_type not in {"user", "service"}:
        raise MeshAuthError("Invalid mesh actor type")
    roles: tuple[str, ...] = ()
    encoded_roles = lower.get("x-cairnly-mesh-user-roles")
    if encoded_roles:
        try:
            parsed = _unb64_json(encoded_roles)
            if isinstance(parsed, list):
                roles = tuple(str(role) for role in parsed)
        except Exception:
            roles = ()
    return MeshIdentity(
        actor_type=actor_type,  # type: ignore[arg-type]
        service=lower.get("x-cairnly-mesh-service"),
        user_id=_decode_identity_value(lower.get("x-cairnly-mesh-user-id")),
        email=_decode_identity_value(lower.get("x-cairnly-mesh-user-email")),
        name=_decode_identity_value(lower.get("x-cairnly-mesh-user-name")),
        roles=roles,
        team_id=_decode_identity_value(lower.get("x-cairnly-mesh-team-id")),
        session_id=_decode_identity_value(lower.get("x-cairnly-mesh-session-id")),
        raw=dict(lower),
    )


__all__ = [
    "MESH_HEADER_PREFIX",
    "build_mesh_headers",
    "strip_mesh_headers",
    "verify_mesh_headers",
]
