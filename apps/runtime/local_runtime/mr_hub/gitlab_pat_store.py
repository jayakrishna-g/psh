"""Encrypted on-device GitLab PAT storage for the desktop MR Hub feature.

The PAT never goes to mr-hub Mongo. The local runtime encrypts it with a
Fernet key kept under the runtime data dir and injects it as
``X-Gitlab-Token`` on proxied REST/MCP calls.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import SplitResult, urlsplit, urlunsplit

import httpx2
import structlog
from cryptography.fernet import Fernet, InvalidToken

from local_runtime.network.http import make_http_client
from local_runtime.settings import data_dir

logger = structlog.get_logger(__name__)

GITLAB_TOKEN_HEADER = "X-Gitlab-Token"
#: The instance the token belongs to. mr-hub treats it as a selector over
#: its own allowlist, never as a destination.
GITLAB_URL_HEADER = "X-Gitlab-Url"
_DEFAULT_GITLAB_URL = "https://gitlab.com"
_REQUIRED_SCOPES = ("api", "read_user")


@dataclass(frozen=True)
class GitlabPatRecord:
    """Non-secret metadata about a stored PAT."""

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


class GitlabPatStore:
    """Fernet-encrypted PAT file under the runtime data directory."""

    def __init__(self, root: Path | None = None) -> None:
        self._root = (root or data_dir() / "secrets").resolve()
        self._key_path = self._root / "gitlab-pat.key"
        self._blob_path = self._root / "gitlab-pat.json"
        self._config_path = self._root / "gitlab-config.json"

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
            logger.warning("gitlab_pat_decrypt_failed", error=str(exc))
            return None

    def get_record(self) -> GitlabPatRecord | None:
        payload = self._read_blob()
        if payload is None:
            return None
        return GitlabPatRecord(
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

    def get_gitlab_url(self) -> str:
        """Return the user override, falling back to deployment configuration."""

        if self._config_path.is_file():
            try:
                payload = json.loads(self._config_path.read_text(encoding="utf-8"))
                configured = (
                    payload.get("gitlab_url") if isinstance(payload, dict) else None
                )
                if isinstance(configured, str):
                    return normalize_gitlab_url(configured)
            except (OSError, json.JSONDecodeError, ValueError) as exc:
                logger.warning("gitlab_config_read_failed", error=str(exc))
        return resolve_default_gitlab_url()

    async def save_token(
        self,
        token: str,
        *,
        authenticated_user_email: str | None = None,
        gitlab_url: str | None = None,
    ) -> dict[str, Any]:
        cleaned = token.strip()
        if len(cleaned) < 10:
            raise ValueError("GitLab token is too short.")

        resolved_gitlab_url = normalize_gitlab_url(
            gitlab_url or self.get_gitlab_url()
        )
        validation = await validate_gitlab_token(
            cleaned,
            gitlab_url=resolved_gitlab_url,
        )
        if not validation["valid"]:
            raise ValueError(str(validation.get("error") or "Invalid GitLab token"))

        gitlab_email = validation.get("email")
        if (
            authenticated_user_email
            and isinstance(gitlab_email, str)
            and gitlab_email.lower() != authenticated_user_email.lower()
        ):
            raise ValueError(
                "Email mismatch: your authenticated email does not match the GitLab token email."
            )

        self._root.mkdir(parents=True, exist_ok=True)
        ciphertext = self._fernet().encrypt(cleaned.encode()).decode()
        now = datetime.now(UTC).isoformat()
        blob = {
            "token": ciphertext,
            "username": validation.get("username"),
            "email": gitlab_email,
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
        self._write_gitlab_url(resolved_gitlab_url)

        record = GitlabPatRecord(
            username=blob["username"] if isinstance(blob["username"], str) else None,
            email=blob["email"] if isinstance(blob["email"], str) else None,
            updated_at=now,
        )
        return record.status_payload(connected=True)

    async def set_gitlab_url(self, gitlab_url: str) -> dict[str, Any]:
        """Persist a URL override, validating an existing PAT before switching."""

        normalized = normalize_gitlab_url(gitlab_url)
        token = self.get_token()
        if token:
            validation = await validate_gitlab_token(token, gitlab_url=normalized)
            if not validation["valid"]:
                raise ValueError(str(validation.get("error") or "Invalid GitLab token"))
        self._write_gitlab_url(normalized)
        return {**self.status(), "gitlab_url": normalized}

    def clear(self) -> dict[str, Any]:
        try:
            self._blob_path.unlink(missing_ok=True)
        except OSError as exc:
            logger.warning("gitlab_pat_clear_failed", error=str(exc))
        return {"connected": False, "storage": "local"}

    def _read_blob(self) -> dict[str, Any] | None:
        if not self._blob_path.is_file():
            return None
        try:
            raw = json.loads(self._blob_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning("gitlab_pat_read_failed", error=str(exc))
            return None
        return raw if isinstance(raw, dict) else None

    def _write_gitlab_url(self, gitlab_url: str) -> None:
        self._root.mkdir(parents=True, exist_ok=True)
        tmp = self._config_path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"gitlab_url": gitlab_url}), encoding="utf-8")
        os.replace(tmp, self._config_path)
        try:
            os.chmod(self._config_path, 0o600)
        except OSError:
            pass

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


_store: GitlabPatStore | None = None


def get_gitlab_pat_store() -> GitlabPatStore:
    global _store
    if _store is None:
        _store = GitlabPatStore()
    return _store


def normalize_gitlab_url(value: str) -> str:
    """Normalize a GitLab instance base URL for durable matching."""

    candidate = value.strip()
    if not candidate:
        raise ValueError("GitLab instance URL is required.")
    if "://" not in candidate:
        candidate = f"https://{candidate}"
    try:
        parsed = urlsplit(candidate)
        port = parsed.port
    except ValueError as exc:
        raise ValueError("GitLab instance URL is invalid.") from exc
    scheme = parsed.scheme.lower()
    hostname = parsed.hostname.lower() if parsed.hostname else ""
    if scheme not in {"http", "https"} or not hostname:
        raise ValueError("GitLab instance URL must use HTTP or HTTPS.")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError(
            "GitLab instance URL cannot contain credentials, query parameters, or a fragment."
        )

    host = f"[{hostname}]" if ":" in hostname else hostname
    default_port = (scheme == "https" and port == 443) or (
        scheme == "http" and port == 80
    )
    if port is not None and not default_port:
        host = f"{host}:{port}"
    path = parsed.path.rstrip("/")
    return urlunsplit(SplitResult(scheme, host, path, "", ""))


def resolve_default_gitlab_url() -> str:
    explicit = (
        os.environ.get("GITLAB_URL")
        or os.environ.get("GITLAB_HOST")
        or ""
    ).strip()
    if explicit:
        return normalize_gitlab_url(explicit)
    try:
        from local_runtime.settings import get_settings

        settings = get_settings()
        host = getattr(settings, "gitlab_url", None) or getattr(settings, "gitlab_host", None)
        if isinstance(host, str) and host.strip():
            return normalize_gitlab_url(host)
    except Exception:
        pass
    return _DEFAULT_GITLAB_URL


def resolve_gitlab_url() -> str:
    return get_gitlab_pat_store().get_gitlab_url()


async def validate_gitlab_token(
    token: str,
    *,
    gitlab_url: str,
    timeout: float = 10.0,
) -> dict[str, Any]:
    """Validate a PAT against GitLab and required scopes."""

    base = gitlab_url.rstrip("/")
    headers = {"PRIVATE-TOKEN": token}
    async with make_http_client(timeout=timeout) as client:
        try:
            user_response = await client.get(f"{base}/api/v4/user", headers=headers)
        except httpx2.TimeoutException:
            return {"valid": False, "error": "GitLab API timeout. Please try again."}
        except Exception as exc:
            return {"valid": False, "error": f"Failed to validate token: {exc}"}

        if user_response.status_code != 200:
            return {
                "valid": False,
                "error": f"Invalid GitLab token: HTTP {user_response.status_code}.",
            }
        user_data = user_response.json()

        token_response = await client.get(
            f"{base}/api/v4/personal_access_tokens/self",
            headers=headers,
        )

    scopes: list[str] = []
    if token_response.status_code == 200:
        raw_scopes = token_response.json().get("scopes", [])
        scopes = [scope for scope in raw_scopes if isinstance(scope, str)]
        missing = [scope for scope in _REQUIRED_SCOPES if scope not in scopes]
        if missing:
            return {
                "valid": False,
                "error": (
                    "GitLab token is missing required scope(s): "
                    f"{', '.join(missing)}. Current scopes: {', '.join(scopes) or 'none'}."
                ),
                "scopes": scopes,
            }
    else:
        logger.warning(
            "gitlab_pat_scope_inspect_failed",
            status_code=token_response.status_code,
        )

    return {
        "valid": True,
        "username": user_data.get("username"),
        "email": user_data.get("email"),
        "scopes": scopes,
    }
