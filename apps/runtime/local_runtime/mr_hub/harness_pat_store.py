"""Encrypted on-device Harness API token storage for the desktop MR Hub feature.

Same pattern as :mod:`gitlab_pat_store`: the token never goes to mr-hub Mongo.
The local runtime encrypts it under the runtime data dir and injects it as
``X-Harness-Token`` on proxied REST/MCP calls so ``get_mr_pipeline_logs`` can
fetch Harness CI logs.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx2
import structlog
from cryptography.fernet import Fernet, InvalidToken

from local_runtime.network.http import make_http_client
from local_runtime.settings import data_dir

logger = structlog.get_logger(__name__)

HARNESS_TOKEN_HEADER = "X-Harness-Token"
_DEFAULT_HARNESS_URL = "https://app.harness.io"


@dataclass(frozen=True)
class HarnessPatRecord:
    """Non-secret metadata about a stored Harness token."""

    username: str | None = None
    email: str | None = None
    updated_at: str | None = None
    validation_error: str | None = None

    def status_payload(self, *, connected: bool) -> dict[str, Any]:
        return {
            "connected": connected,
            "username": self.username,
            "email": self.email,
            "validation_error": self.validation_error,
            "last_used_at": self.updated_at,
            "storage": "local",
        }


class HarnessPatStore:
    """Fernet-encrypted Harness token file under the runtime data directory."""

    def __init__(self, root: Path | None = None) -> None:
        self._root = (root or data_dir() / "secrets").resolve()
        self._key_path = self._root / "harness-pat.key"
        self._blob_path = self._root / "harness-pat.json"

    def has_token(self) -> bool:
        return self._blob_path.is_file()

    def get_token(self) -> str | None:
        payload = self._read_blob()
        if payload is None:
            return None
        ciphertext = payload.get("token")
        if not isinstance(ciphertext, str) or not ciphertext:
            return None
        try:
            return self._fernet().decrypt(ciphertext.encode()).decode()
        except (InvalidToken, ValueError) as exc:
            logger.warning("harness_pat_decrypt_failed", error=str(exc))
            return None

    def get_record(self) -> HarnessPatRecord | None:
        payload = self._read_blob()
        if payload is None:
            return None
        return HarnessPatRecord(
            username=payload.get("username") if isinstance(payload.get("username"), str) else None,
            email=payload.get("email") if isinstance(payload.get("email"), str) else None,
            updated_at=(
                payload.get("updated_at")
                if isinstance(payload.get("updated_at"), str)
                else None
            ),
            validation_error=(
                payload.get("validation_error")
                if isinstance(payload.get("validation_error"), str)
                else None
            ),
        )

    def status(self) -> dict[str, Any]:
        record = self.get_record()
        if record is None or not self.get_token():
            return {"connected": False, "storage": "local"}
        return record.status_payload(connected=True)

    async def save_token(
        self,
        token: str,
        *,
        harness_url: str | None = None,
    ) -> dict[str, Any]:
        cleaned = token.strip()
        if len(cleaned) < 8:
            raise ValueError("Harness token is too short.")

        validation = await validate_harness_token(
            cleaned,
            harness_url=harness_url or resolve_harness_url(),
        )
        if not validation["valid"]:
            raise ValueError(str(validation.get("error") or "Invalid Harness token"))

        self._root.mkdir(parents=True, exist_ok=True)
        ciphertext = self._fernet().encrypt(cleaned.encode()).decode()
        now = datetime.now(UTC).isoformat()
        blob = {
            "token": ciphertext,
            "username": validation.get("username"),
            "email": validation.get("email"),
            "updated_at": now,
            "validation_error": None,
        }
        tmp = self._blob_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(blob), encoding="utf-8")
        os.replace(tmp, self._blob_path)
        try:
            os.chmod(self._blob_path, 0o600)
        except OSError:
            pass

        record = HarnessPatRecord(
            username=blob["username"] if isinstance(blob["username"], str) else None,
            email=blob["email"] if isinstance(blob["email"], str) else None,
            updated_at=now,
        )
        return record.status_payload(connected=True)

    def clear(self) -> dict[str, Any]:
        try:
            self._blob_path.unlink(missing_ok=True)
        except OSError as exc:
            logger.warning("harness_pat_clear_failed", error=str(exc))
        return {"connected": False, "storage": "local"}

    def _read_blob(self) -> dict[str, Any] | None:
        if not self._blob_path.is_file():
            return None
        try:
            raw = json.loads(self._blob_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning("harness_pat_read_failed", error=str(exc))
            return None
        return raw if isinstance(raw, dict) else None

    def _fernet(self) -> Fernet:
        self._root.mkdir(parents=True, exist_ok=True)
        if self._key_path.is_file():
            key = self._key_path.read_bytes().strip()
        else:
            key = Fernet.generate_key()
            self._key_path.write_bytes(key + b"\n")
            try:
                os.chmod(self._key_path, 0o600)
            except OSError:
                pass
        return Fernet(key)


_store: HarnessPatStore | None = None


def get_harness_pat_store() -> HarnessPatStore:
    global _store
    if _store is None:
        _store = HarnessPatStore()
    return _store


def resolve_harness_url() -> str:
    explicit = (os.environ.get("HARNESS_URL") or "").strip()
    if explicit:
        return explicit if explicit.startswith("http") else f"https://{explicit.rstrip('/')}"
    return _DEFAULT_HARNESS_URL


async def validate_harness_token(
    token: str,
    *,
    harness_url: str,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Validate a Harness API token against the userinfo endpoint."""

    base = harness_url.rstrip("/")
    headers = {
        "Authorization": f"Bearer {token}",
        "X-Api-Key": token,
        "Accept": "application/json",
    }
    async with make_http_client(timeout=timeout) as client:
        try:
            response = await client.get(f"{base}/api/v1/access/userinfo", headers=headers)
            if response.status_code == 404:
                response = await client.get(f"{base}/api/v1/users", headers=headers)
        except httpx2.TimeoutException:
            return {"valid": False, "error": "Harness API timeout. Please try again."}
        except Exception as exc:
            return {"valid": False, "error": f"Failed to validate token: {exc}"}

    if response.status_code in (401, 403):
        return {
            "valid": False,
            "error": (
                "Invalid Harness API token (unauthorized). Create one under "
                "Permissions → Tokens in your Harness account."
            ),
        }
    if response.status_code >= 400:
        return {
            "valid": False,
            "error": f"Invalid Harness token: HTTP {response.status_code}.",
        }

    username: str | None = None
    email: str | None = None
    try:
        data = response.json()
    except ValueError:
        data = None
    if isinstance(data, dict):
        # Descend through `data` wrappers until the object actually holding the
        # user is reached. A single unwrap is not enough: the body is
        # {"code": 0, "data": {"data": {"username": ...}}} on at least some
        # deployments, and stopping one level early left the account signed in
        # but unnamed.
        payload = data
        for _ in range(4):
            if isinstance(payload, dict) and isinstance(payload.get("data"), dict):
                payload = payload["data"]
                continue
            break
        if isinstance(payload, dict):
            raw_user = (
                payload.get("username")
                or payload.get("name")
                or payload.get("user_name")
            )
            raw_email = payload.get("email") or payload.get("mail")
            username = raw_user.strip() if isinstance(raw_user, str) and raw_user.strip() else None
            email = raw_email.strip() if isinstance(raw_email, str) and raw_email.strip() else None

    return {"valid": True, "username": username, "email": email}
