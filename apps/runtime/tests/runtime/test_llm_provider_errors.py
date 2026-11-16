"""Provider discovery failures must be specific, actionable, and secret-free."""

from __future__ import annotations

import json

import httpx2
import pytest
from local_runtime.llm.clients import (
    PROVIDER_TIMEOUT_MESSAGE,
    error_code,
    provider_error_detail,
    provider_failure_context,
    redacted_error,
)
from local_runtime.llm.registry import LlmRegistryError


def _status_error(
    status: int,
    body: object | None = None,
    *,
    url: str = "https://api.example.com/v1/models",
    text: str | None = None,
) -> httpx2.HTTPStatusError:
    request = httpx2.Request("GET", url)
    if text is not None:
        response = httpx2.Response(status, request=request, text=text)
    else:
        response = httpx2.Response(status, request=request, json=body)
    try:
        response.raise_for_status()
    except httpx2.HTTPStatusError as exc:
        return exc
    raise AssertionError("expected raise_for_status to raise")


# ---------------------------------------------------------------------------
# Secret redaction — the reason this module never uses str(exc) on HTTP errors.
# ---------------------------------------------------------------------------
def test_api_key_in_url_is_never_echoed() -> None:
    """httpx2 renders the full URL into str(exc); Gemini puts the key there."""

    secret = "AIzaSyEXAMPLE_SUPER_SECRET_KEY"
    exc = _status_error(
        401,
        {"error": {"message": "API key not valid"}},
        url=f"https://generativelanguage.googleapis.com/v1beta/models?key={secret}",
    )

    # Guard the premise: the raw exception really does leak the key.
    assert secret in str(exc)

    message = redacted_error(exc, api_key=secret)
    assert secret not in message
    assert "googleapis.com" not in message


def test_api_key_echoed_in_response_body_is_redacted() -> None:
    secret = "sk-live-abcdef1234567890"
    exc = _status_error(401, {"error": {"message": f"Invalid key: {secret}"}})

    message = redacted_error(exc, api_key=secret)

    assert secret not in message
    assert "[redacted]" in message


def test_short_api_key_is_not_used_for_redaction() -> None:
    """A 3-char key would blank out unrelated substrings; skip those."""

    exc = _status_error(401, {"error": {"message": "the key is invalid"}})

    message = redacted_error(exc, api_key="key")

    assert "[redacted]" not in message


# ---------------------------------------------------------------------------
# The provider's own explanation reaches the user.
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ({"error": {"message": "Invalid API key provided"}}, "Invalid API key provided"),
        ({"error": "quota exceeded"}, "quota exceeded"),
        ({"message": "model list unavailable"}, "model list unavailable"),
        ({"detail": "Not authenticated"}, "Not authenticated"),
        ({"error": {"msg": "bad token"}}, "bad token"),
    ],
)
def test_provider_error_detail_understands_common_shapes(body: dict, expected: str) -> None:
    exc = _status_error(400, body)

    assert provider_error_detail(exc.response, api_key=None) == expected


def test_upstream_message_is_included_in_the_user_facing_error() -> None:
    exc = _status_error(401, {"error": {"message": "Invalid API key provided"}})

    message = redacted_error(exc, api_key=None)

    assert "HTTP 401" in message
    assert "Invalid API key provided" in message
    assert "API key" in message  # actionable hint


def test_html_error_body_is_not_pasted_into_the_message() -> None:
    """A proxy returning an HTML 401 must not dump markup into the toast."""

    exc = _status_error(401, text="<html><body>401 Unauthorized</body></html>")

    message = redacted_error(exc, api_key=None)

    assert "<html>" not in message
    assert "HTTP 401" in message


def test_long_provider_detail_is_truncated() -> None:
    exc = _status_error(500, {"error": {"message": "x" * 5000}})

    message = redacted_error(exc, api_key=None)

    assert len(message) < 600
    assert message.endswith("…")
    assert "This is a problem on the provider's side" in message


def test_provider_detail_is_the_last_clause() -> None:
    """Localized clients rebuild this sentence and append the provider's own
    words at the end; the English copy has to agree so both read the same."""

    exc = _status_error(401, {"error": {"message": "Invalid API key provided"}})

    message = redacted_error(exc, api_key=None)

    assert message.endswith("Provider said: Invalid API key provided")
    assert message.index("Check that the API key") < message.index("Provider said:")


def test_multiline_detail_is_collapsed_to_one_line() -> None:
    exc = _status_error(500, {"error": {"message": "line one\nline two\n\tline three"}})

    message = redacted_error(exc, api_key=None)

    assert "\n" not in message
    assert "line one line two line three" in message


# ---------------------------------------------------------------------------
# Non-HTTP failures read like sentences, not Python class names.
# ---------------------------------------------------------------------------
def test_connect_error_explains_itself_without_a_class_name() -> None:
    request = httpx2.Request("GET", "http://127.0.0.1:9/v1/models")

    message = redacted_error(httpx2.ConnectError("refused", request=request))

    assert "ConnectError" not in message
    assert "Base URL" in message
    # The prefix already says "Could not reach" — the detail must not repeat it.
    assert message.lower().count("could not be reached") == 0


def test_server_side_failures_are_not_described_as_a_rejection() -> None:
    """A 5xx is the provider falling over, not refusing the caller."""

    assert "rejected" not in redacted_error(_status_error(503, {"error": "down"}))
    assert "rejected" in redacted_error(_status_error(403, {"error": "nope"}))


def test_timeout_is_distinguished_from_unreachable() -> None:
    request = httpx2.Request("GET", "http://example.com/v1/models")

    message = redacted_error(httpx2.ReadTimeout("slow", request=request))

    assert "ReadTimeout" not in message
    assert "time" in message.lower()


def test_unsupported_protocol_points_at_the_scheme() -> None:
    request = httpx2.Request("GET", "http://example.com/v1/models")

    message = redacted_error(httpx2.UnsupportedProtocol("bad scheme", request=request))

    assert "http://" in message


def test_invalid_url_is_treated_as_a_transport_failure() -> None:
    """httpx2.InvalidURL derives from Exception, not RequestError — it must
    still get a URL-shaped message rather than the generic fallback."""

    assert not issubclass(httpx2.InvalidURL, httpx2.RequestError)  # guard the premise

    message = redacted_error(httpx2.InvalidURL("no scheme"))

    assert "Base URL" in message
    assert "unexpected reason" not in message
    assert error_code(httpx2.InvalidURL("no scheme")) == "upstream_invalid_url"


def test_invalid_json_body_does_not_leak_python_exception_text() -> None:
    """A 200 that isn't JSON used to surface 'Expecting value: line 1 ...'."""

    message = redacted_error(json.JSONDecodeError("Expecting value", "not json", 0))

    assert "Expecting value" not in message
    assert "line 1" not in message
    assert "not valid JSON" in message
    assert "/v1" in message


# ---------------------------------------------------------------------------
# Machine-readable classification.
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("status", "expected"),
    [
        (401, "upstream_unauthorized"),
        (403, "upstream_forbidden"),
        (404, "upstream_not_found"),
        (408, "upstream_timeout"),
        (429, "upstream_rate_limited"),
        (500, "upstream_unavailable"),
        (503, "upstream_unavailable"),
        (418, "upstream_error"),
    ],
)
def test_error_code_distinguishes_http_statuses(status: int, expected: str) -> None:
    assert error_code(_status_error(status, {"error": "x"})) == expected


def test_error_code_distinguishes_transport_failures() -> None:
    request = httpx2.Request("GET", "http://example.com/v1/models")

    assert error_code(httpx2.ConnectError("x", request=request)) == "upstream_unreachable"
    assert error_code(httpx2.ReadTimeout("x", request=request)) == "upstream_timeout"
    assert (
        error_code(httpx2.UnsupportedProtocol("x", request=request)) == "upstream_invalid_url"
    )
    assert error_code(json.JSONDecodeError("x", "y", 0)) == "upstream_invalid_response"


def test_every_failure_mode_gets_a_distinct_code() -> None:
    """The bug this fixes: all of these used to collapse to 'bad_gateway'."""

    request = httpx2.Request("GET", "http://example.com/v1/models")
    codes = {
        error_code(_status_error(401, {"error": "x"})),
        error_code(_status_error(403, {"error": "x"})),
        error_code(_status_error(404, {"error": "x"})),
        error_code(_status_error(429, {"error": "x"})),
        error_code(_status_error(500, {"error": "x"})),
        error_code(httpx2.ConnectError("x", request=request)),
        error_code(json.JSONDecodeError("x", "y", 0)),
    }

    assert len(codes) == 7


# ---------------------------------------------------------------------------
# The code has to survive the HTTP layer, not just exist in the registry.
# ---------------------------------------------------------------------------
def _envelope_for(exc: LlmRegistryError) -> tuple[int, dict]:
    """Run one registry error through the real router + envelope handlers."""

    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from local_runtime.errors import install_error_handlers
    from local_runtime.llm.http_router import _raise_http

    app = FastAPI()
    install_error_handlers(app)

    @app.get("/boom")
    async def boom() -> None:
        _raise_http(exc)

    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.get("/boom")
    return response.status_code, response.json()


def test_named_cause_reaches_the_response_envelope() -> None:
    status, body = _envelope_for(
        LlmRegistryError(502, "Provider rejected the request (HTTP 401).", "upstream_unauthorized")
    )

    assert status == 502  # never 401 — that would trip the desktop logout path
    assert body["code"] == "upstream_unauthorized"
    assert body["message"] == "Provider rejected the request (HTTP 401)."


def test_uncoded_registry_errors_keep_their_status_derived_code() -> None:
    """Back-compat: the pre-existing raise sites pass no code."""

    status, body = _envelope_for(LlmRegistryError(404, "LLM provider 'x' was not found."))

    assert status == 404
    assert body["code"] == "not_found"
    assert body["message"] == "LLM provider 'x' was not found."
    # A plain-string detail must not start populating `details`.
    assert "details" not in body


def test_preflight_validation_error_is_unchanged() -> None:
    status, body = _envelope_for(LlmRegistryError(422, "Provider base URL is required."))

    assert status == 422
    assert body["code"] == "unprocessable_entity"
    assert body["message"] == "Provider base URL is required."


# ---------------------------------------------------------------------------
# Structured context, so localized clients can rebuild the sentence themselves.
# ---------------------------------------------------------------------------
def test_context_carries_status_and_provider_wording() -> None:
    exc = _status_error(429, {"error": {"message": "You exceeded your quota"}})

    context = provider_failure_context(exc, api_key=None)

    assert context == {
        "upstream_status": 429,
        "provider_detail": "You exceeded your quota",
    }


def test_context_redacts_the_api_key_like_the_message_does() -> None:
    secret = "sk-live-abcdef1234567890"
    exc = _status_error(401, {"error": {"message": f"Invalid key: {secret}"}})

    context = provider_failure_context(exc, api_key=secret)

    assert secret not in context["provider_detail"]


def test_context_omits_detail_when_the_body_has_none() -> None:
    exc = _status_error(503, text="<html>503</html>")

    context = provider_failure_context(exc, api_key=None)

    assert context == {"upstream_status": 503}


def test_context_is_empty_for_transport_failures() -> None:
    """No status and no body exist, so a localized client renders code-only copy."""

    request = httpx2.Request("GET", "http://example.com/v1/models")

    assert provider_failure_context(httpx2.ConnectError("x", request=request)) == {}
    assert provider_failure_context(json.JSONDecodeError("x", "y", 0)) == {}


def test_context_reaches_the_response_envelope() -> None:
    status, body = _envelope_for(
        LlmRegistryError(
            502,
            "Provider rejected the request (HTTP 401).",
            "upstream_unauthorized",
            {"upstream_status": 401, "provider_detail": "Invalid API key provided"},
        )
    )

    assert status == 502
    assert body["code"] == "upstream_unauthorized"
    assert body["details"]["upstream_status"] == 401
    assert body["details"]["provider_detail"] == "Invalid API key provided"


def test_timeout_message_is_shared_by_transport_and_status_paths() -> None:
    request = httpx2.Request("GET", "http://example.com/v1/models")

    assert redacted_error(httpx2.ReadTimeout("x", request=request)) == PROVIDER_TIMEOUT_MESSAGE
    assert error_code(httpx2.ReadTimeout("x", request=request)) == "upstream_timeout"
    assert error_code(_status_error(408, {"error": "x"})) == "upstream_timeout"
