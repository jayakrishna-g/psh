from __future__ import annotations

import httpx
import pytest
from local_runtime.error_messages import humanize_error, humanize_error_text, humanize_exception
from pydantic_ai.exceptions import ModelHTTPError


@pytest.mark.parametrize(
    ("status", "needle"),
    [
        (401, "unauthorized"),
        (403, "unauthorized"),
        (429, "rate limited"),
        (408, "LLM is taking too long to respond"),
        (504, "LLM is taking too long to respond"),
        (500, "temporarily unavailable"),
        (502, "temporarily unavailable"),
        (503, "temporarily unavailable"),
        (400, "shorter message"),
        (404, "HTTP 404"),
    ],
)
def test_status_code_mapping(status: int, needle: str) -> None:
    msg = humanize_error_text("status_code: x, body: raw dump", status_code=status)
    assert needle in msg
    # The raw dump must never leak through a mapped status.
    assert "raw dump" not in msg


def test_unknown_status_falls_back_to_text() -> None:
    # 418 is not specially mapped but is a 4xx -> generic rejection.
    assert "HTTP 418" in humanize_error_text("teapot", status_code=418)


@pytest.mark.parametrize(
    "hint",
    [
        # pydantic-ai MCPServer (1.x)
        "Set the `tool_prefix` attribute to avoid name conflicts.",
        # pydantic-ai MCPToolset (v2)
        'Wrap the toolset with `.prefixed("...")` to disambiguate tool names from multiple MCP servers.',
    ],
)
def test_mcp_tool_conflicts_get_their_code_and_the_tool_name(hint: str) -> None:
    raw = (
        "MCPToolset 'beta' defines a tool whose name conflicts with existing tool "
        f"from MCPToolset 'alpha': 'search'. {hint}"
    )
    out = humanize_error(raw)
    assert out.code == "tool_prefix_conflict"
    assert out.detail == "search"


def test_tool_prefix_conflict_pattern() -> None:
    raw = "Tool name conflicts: tool 'search' from server 'a' and 'b'. Set tool_prefix."
    out = humanize_error_text(raw)
    assert "Tool name conflict" in out
    # The config's tool_prefix is never read; renaming a server is what works.
    assert "tool_prefix" not in out
    assert "Rename or remove one of the MCP servers" in out
    assert "search" in out


def test_connection_error_pattern() -> None:
    out = humanize_error_text("Connection refused while dialing localhost:9000")
    assert "Couldn't reach a required service" in out


def test_taskgroup_error_pattern_is_not_shown_raw() -> None:
    out = humanize_error_text("unhandled errors in a TaskGroup (1 sub-exception)")
    assert "temporarily unavailable" in out
    assert "TaskGroup" not in out


def test_unrecognized_error_is_passed_through() -> None:
    # No status, no known pattern -> never hide detail.
    assert humanize_error_text("something weird happened") == "something weird happened"


def test_empty_error_has_fallback() -> None:
    assert humanize_error_text(None) == "The request failed."
    assert humanize_error_text("") == "The request failed."


def test_humanize_exception_reads_model_http_error_status() -> None:
    exc = ModelHTTPError(status_code=503, model_name="some-model", body="upstream boom")
    out = humanize_exception(exc)
    assert "temporarily unavailable" in out
    assert "upstream boom" not in out


def test_image_incompatible_model_error_takes_precedence_over_server_status() -> None:
    exc = ModelHTTPError(
        status_code=500,
        model_name="text-only-model",
        body={"error": {"message": "Model is not compatible with images"}},
    )

    out = humanize_exception(exc)

    assert out == (
        "The selected model does not support images. "
        "Choose a model that supports images and try again."
    )


def test_text_only_model_error_takes_precedence_over_gateway_status() -> None:
    exc = ModelHTTPError(
        status_code=502,
        model_name="private-coding",
        body={
            "error": {
                "type": "upstream_error",
                "message": (
                    "litellm.BadRequestError: OpenAIException - Model only supports "
                    "text input; received unsupported content type 'image_url'."
                ),
            }
        },
    )

    out = humanize_exception(exc)

    assert out == (
        "The selected model does not support images. "
        "Choose a model that supports images and try again."
    )


def test_humanize_exception_reads_response_status_code() -> None:
    class _Resp:
        status_code = 429

    class _Httpish(Exception):
        response = _Resp()

    assert "rate limited" in humanize_exception(_Httpish("429 Too Many Requests"))


def test_humanize_exception_reads_nested_httpx_timeout() -> None:
    exc = ExceptionGroup(
        "unhandled errors in a TaskGroup",
        [httpx.ConnectTimeout("connect timed out")],
    )
    out = humanize_exception(exc)
    assert "LLM is taking too long to respond" in out
    assert "TaskGroup" not in out


def test_humanize_exception_plain_exception_passes_through() -> None:
    assert humanize_exception(ValueError("boom")) == "boom"


def _body(error_type: str, message: str = "provider said no") -> dict:
    return {"error": {"type": error_type, "message": message, "code": 400}}


@pytest.mark.parametrize(
    ("error_type", "needle"),
    [
        ("context_length_exceeded", "too long for the model's context window"),
        ("authentication_error", "credentials aren't working"),
        ("permission_error", "Access to this model was denied"),
        ("model_not_found", "isn't available"),
        ("content_policy_violation", "content policy"),
        ("invalid_request_error", "rejected the request"),
        ("rate_limit_error", "rate limited"),
        ("timeout", "LLM is taking too long to respond"),
        ("connection_error", "Couldn't reach the model service"),
        ("service_unavailable", "temporarily unavailable"),
        ("budget_exceeded", "budget"),
        ("image_fetch_error", "couldn't download an attached image"),
        ("invalid_model_output", "couldn't be read"),
        ("mid_stream_failure", "stopped part-way"),
        ("bad_gateway", "gateway couldn't reach the model"),
        ("unsupported_parameter", "doesn't support one of the requested options"),
        ("guardrail_blocked", "safety guardrail blocked"),
        ("model_config_error", "misconfigured"),
    ],
)
def test_structured_error_type_drives_the_message(error_type: str, needle: str) -> None:
    # Same status for every case: the type is what must distinguish them.
    out = humanize_error_text("raw dump", status_code=502, error_body=_body(error_type))
    assert needle in out
    assert "raw dump" not in out


def test_distinct_upstream_failures_do_not_render_identically() -> None:
    rendered = {
        humanize_error_text(
            "status_code: 502, model_name: m, body: {...}",
            status_code=502,
            error_body=_body(error_type, message),
        )
        for error_type, message in (
            ("invalid_request_error", "tool call schema is invalid"),
            ("model_not_found", "LLM 'ghost' not found in marketplace"),
            ("upstream_error", "provider returned malformed SSE"),
        )
    }
    assert len(rendered) == 3


def test_structured_message_is_appended_as_detail() -> None:
    out = humanize_error_text(
        None,
        status_code=400,
        error_body=_body("invalid_request_error", "max_tokens must be <= 8192"),
    )
    assert "max_tokens must be <= 8192" in out


def test_detail_strips_provider_wrapper_prefixes() -> None:
    out = humanize_error_text(
        None,
        status_code=400,
        error_body=_body(
            "invalid_request_error",
            "litellm.BadRequestError: OpenAIException - tool 'x' is unknown",
        ),
    )
    assert "tool 'x' is unknown" in out
    assert "litellm" not in out
    assert "OpenAIException" not in out


def test_raw_dump_in_structured_message_is_dropped() -> None:
    out = humanize_error_text(
        None,
        status_code=502,
        error_body=_body("upstream_error", "status_code: 502, body: {'raw': 'dump'}"),
    )
    assert "status_code" not in out
    assert "temporarily unavailable" in out


def test_long_detail_is_truncated() -> None:
    out = humanize_error_text(
        None, status_code=400, error_body=_body("invalid_request_error", "x" * 900)
    )
    assert len(out) < 400
    assert out.endswith("…)")


def test_image_support_detection_reads_structured_message() -> None:
    out = humanize_error_text(
        None,
        status_code=502,
        error_body=_body("upstream_error", "Model only supports text input; got image_url"),
    )
    assert out == (
        "The selected model does not support images. "
        "Choose a model that supports images and try again."
    )


def test_generic_type_does_not_shadow_a_4xx_status() -> None:
    """An ``upstream_error`` type says nothing; a 4xx alongside it does."""
    out = humanize_error_text(
        None, status_code=413, error_body=_body("upstream_error", "payload too large")
    )
    assert "HTTP 413" in out
    assert "temporarily unavailable" not in out


def test_generic_type_still_used_for_5xx() -> None:
    out = humanize_error_text(None, status_code=502, error_body=_body("upstream_error"))
    assert "temporarily unavailable" in out


_NO_SETTING_TO_CHECK = ("api key", "base url", "settings", "check your connection")


@pytest.mark.parametrize(
    "error_type",
    [
        "authentication_error",
        "permission_error",
        "model_not_found",
        "connection_error",
        "model_config_error",
    ],
)
def test_managed_model_copy_never_points_at_a_setting_the_user_lacks(
    error_type: str,
) -> None:
    """Marketplace/gateway models are not configured by the user.

    "Check the API key" or "check the Base URL" sends them looking for a
    setting that does not exist for these models.
    """
    out = humanize_error_text(None, status_code=500, error_body=_body(error_type)).lower()

    for phrase in _NO_SETTING_TO_CHECK:
        assert phrase not in out, f"{error_type} tells the user to check {phrase!r}"


@pytest.mark.parametrize(
    ("error_type", "needle"),
    [
        ("authentication_error", "Settings → Models"),
        ("permission_error", "permissions"),
        ("model_not_found", "Base URL"),
        ("connection_error", "Base URL"),
        ("model_config_error", "Base URL"),
    ],
)
def test_user_configured_model_copy_points_at_the_setting_they_own(
    error_type: str, needle: str
) -> None:
    out = humanize_error_text(
        None,
        status_code=500,
        error_body=_body(error_type),
        model_is_user_configured=True,
    )

    assert needle in out


def test_ownership_does_not_change_copy_the_user_can_act_on_either_way() -> None:
    for error_type in ("invalid_request_error", "rate_limit_error", "guardrail_blocked"):
        body = _body(error_type)
        assert humanize_error_text(None, status_code=400, error_body=body) == (
            humanize_error_text(
                None, status_code=400, error_body=body, model_is_user_configured=True
            )
        )


def test_flat_provider_body_from_direct_call_is_still_classified() -> None:
    """Direct-provider (BYO) errors arrive UNWRAPPED: the openai SDK does
    ``body.get("error", body)`` before pydantic-ai stores it, so the body is
    the inner ``{"message", "type", "code"}`` dict, not ``{"error": {...}}``.
    """
    flat_body = {
        "message": "Incorrect API key provided: sk-***",
        "type": "invalid_request_error",
        "code": "invalid_api_key",
    }

    out = humanize_error_text(
        None, status_code=401, error_body=flat_body, model_is_user_configured=True
    )

    assert "Settings → Models" in out
    assert "sign in again" not in out


def test_byo_provider_401_points_at_the_key_not_the_session() -> None:
    """OpenAI labels auth failures ``type: invalid_request_error``, so the
    status — not the provider's type vocabulary — must drive access failures.
    Re-logging into cairnly cannot fix a revoked provider key."""
    body = {"error": {"message": "Incorrect API key provided", "type": "invalid_request_error"}}

    user_configured = humanize_error_text(
        None, status_code=401, error_body=body, model_is_user_configured=True
    )
    managed = humanize_error_text(None, status_code=401, error_body=body)

    assert "Settings → Models" in user_configured
    assert "admin" in managed
    assert "sign in again" not in user_configured
    assert "sign in again" not in managed


def test_unstructured_401_still_asks_the_user_to_sign_in() -> None:
    """A 401 with no gateway error body is the user's own session expiring
    (api-gateway rejecting them), not a provider credential problem."""
    out = humanize_error_text("Unauthorized", status_code=401)

    assert "sign in again" in out


def test_humanize_exception_uses_model_http_error_body_type() -> None:
    exc = ModelHTTPError(
        status_code=500,
        model_name="m",
        body=_body("model_not_found", "LLM 'ghost' not found in marketplace"),
    )
    out = humanize_exception(exc)
    assert "isn't available" in out
    assert "ghost" in out


@pytest.mark.parametrize("message", ["ReadTimeout", "ReadTimeout: ", "Request timed out."])
def test_model_read_timeout_text_is_actionable(message: str) -> None:
    assert humanize_error_text(message) == "LLM is taking too long to respond"


def test_model_read_timeout_exception_is_actionable() -> None:
    assert humanize_exception(httpx.ReadTimeout("")) == "LLM is taking too long to respond"
