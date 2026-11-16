from __future__ import annotations

import json

import pytest
from local_runtime.llm.context_errors import is_context_overflow_error


def _bodies(message: str) -> list:
    """Every shape a user-configured OpenAI-compatible provider's 400 arrives in."""
    wrapped = {
        "error": {
            "code": "invalid_parameter_error",
            "param": None,
            "message": message,
            "type": "invalid_request_error",
        },
        "id": "chatcmpl-b31a1e9f-0873-4ec3-bd6a-defd48da40b1",
    }
    sse = f"data: {json.dumps(wrapped, separators=(',', ':'))}"
    # Wrapped, flat (the openai SDK unwraps "error"), and the raw SSE frame
    # the SDK keeps as text when a streaming request fails before any chunk.
    return [
        pytest.param(wrapped, id=f"{message[:32]}-wrapped"),
        pytest.param(wrapped["error"], id=f"{message[:32]}-flat"),
        pytest.param(sse, id=f"{message[:32]}-sse"),
        pytest.param(f"{sse}\n\n", id=f"{message[:32]}-sse-framed"),
    ]


@pytest.mark.parametrize(
    "body",
    [
        *_bodies("Range of input length should be [1, 983616]"),
        *_bodies("Input length should be between 1 and 131072 tokens"),
        *_bodies("Prompt length must be at most 32,768 tokens"),
        *_bodies("input token length must be less than or equal to 8192"),
    ],
)
def test_input_size_bound_is_context_overflow(body) -> None:
    assert is_context_overflow_error(body, status=400, error="")


def test_sse_overflow_body_from_a_live_runtime_log() -> None:
    body = (
        'data: {"error":{"code":"invalid_parameter_error","param":null,'
        '"message":"Range of input length should be [1, 983616]",'
        '"type":"invalid_request_error"},'
        '"id":"chatcmpl-b31a1e9f-0873-4ec3-bd6a-defd48da40b1"}'
    )
    assert is_context_overflow_error(body, status=400, error=f"status_code: 400, body: {body}")


@pytest.mark.parametrize(
    "body",
    [
        *_bodies("Download multimodal file timed out"),
        *_bodies("Range of max_tokens should be [1, 65536]"),
        *_bodies("Prompt length must be a positive integer"),
        *_bodies("Output length should be at most 8192 tokens"),
    ],
)
def test_unrelated_invalid_parameter_errors_are_not_overflow(body) -> None:
    assert not is_context_overflow_error(body, status=400, error="")


@pytest.mark.parametrize("status", [401, 403, 429, 500])
def test_overflow_text_keeps_status_policy(status) -> None:
    body = _bodies("Range of input length should be [1, 983616]")[2].values[0]
    assert not is_context_overflow_error(body, status=status, error="")


def test_sse_frame_inspects_only_the_provider_message() -> None:
    body = "data: " + json.dumps({
        "error": {"type": "invalid_request_error", "message": "Invalid parameter"},
        "request": {"prompt": "Range of input length should be [1, 983616]"},
    })
    assert not is_context_overflow_error(body, status=400, error="")


def test_sse_frame_with_specific_type_uses_the_type() -> None:
    body = "data: " + json.dumps({"error": {"type": "context_length_exceeded", "message": "too long"}})
    assert is_context_overflow_error(body, status=400, error="")


def test_undecodable_sse_frame_falls_back_to_text_matching() -> None:
    assert is_context_overflow_error(
        "data: Range of input length should be [1, 983616]", status=400, error=""
    )
