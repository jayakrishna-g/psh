"""HTTP health and readiness probes against a running runtime."""

from __future__ import annotations

import json
import time
from typing import Any

import httpx2

from local_runtime.network.http import make_local_sync_http_client

_TERMINAL_RUNTIME_FAILURE_CODES = {
    "migration_failed",
    "migration_failed_terminal",
    "runtime_too_old_for_data",
    "runtime_storage_initialization_failed",
}


def _fetch_health(port: int, *, client: httpx2.Client | None = None) -> dict[str, Any] | None:
    try:
        url = f"http://127.0.0.1:{port}/health"
        if client is not None:
            response = client.get(url, timeout=1)
        else:
            with make_local_sync_http_client(timeout=1) as probe:
                response = probe.get(url)
        if response.status_code != 200:
            return None
        payload = response.json()
    except (httpx2.HTTPError, json.JSONDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


def _fetch_runtime_readiness(port: int, *, client: httpx2.Client | None = None) -> tuple[bool, dict[str, Any] | None]:
    """Probe runtime readiness and preserve its structured startup failure."""
    try:
        url = f"http://127.0.0.1:{port}/ready"
        if client is not None:
            response = client.get(url, timeout=1)
        else:
            with make_local_sync_http_client(timeout=1) as probe:
                response = probe.get(url)
    except httpx2.HTTPError:
        return False, {
            "ok": False,
            "error": "runtime_readiness_unavailable",
            "message": "The runtime readiness endpoint is temporarily unavailable.",
            "retryable": True,
        }

    if response.status_code == 200:
        return True, None

    if response.status_code == 404:
        return False, {
            "ok": False,
            "error": "runtime_readiness_unsupported",
            "message": "The running runtime does not expose readiness status.",
            "retryable": False,
        }

    return False, _runtime_failure_from_response(
        response,
        fallback_code="runtime_readiness_failed",
        fallback_message="The runtime did not become ready.",
    )


def _runtime_failure_from_response(
    response: httpx2.Response,
    *,
    fallback_code: str,
    fallback_message: str,
) -> dict[str, Any]:
    """Normalize a runtime HTTP failure into the remote bootstrap contract."""
    try:
        raw_payload = response.json()
    except json.JSONDecodeError:
        raw_payload = None
    payload = raw_payload if isinstance(raw_payload, dict) else {}

    raw_code = payload.get("code")
    code = raw_code if isinstance(raw_code, str) and raw_code else fallback_code
    raw_message = payload.get("message")
    message = (
        raw_message
        if isinstance(raw_message, str) and raw_message
        else fallback_message
    )
    failure: dict[str, Any] = {
        "ok": False,
        "error": code,
        "message": message,
        "retryable": (
            payload["retryable"]
            if isinstance(payload.get("retryable"), bool)
            else code not in _TERMINAL_RUNTIME_FAILURE_CODES
        ),
    }
    request_id = payload.get("request_id")
    if isinstance(request_id, str) and request_id:
        failure["request_id"] = request_id
    details = payload.get("details")
    if isinstance(details, dict):
        failure["details"] = details
    return failure


def _wait_for_runtime_readiness(
    port: int,
    timeout_seconds: float,
) -> tuple[bool, dict[str, Any] | None]:
    deadline = time.monotonic() + max(timeout_seconds, 0)
    while True:
        ready, failure = _fetch_runtime_readiness(port)
        if ready or not failure or failure.get("retryable") is not True:
            return ready, failure
        if time.monotonic() >= deadline:
            return False, failure
        time.sleep(0.2)
