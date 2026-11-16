"""A saved request that carries the runtime's own notices shows what the user wrote."""

from __future__ import annotations

from local_runtime.persistence.chat.history_codec import load_for_ui

NOTICE = (
    '<runtime_context kind="lifecycle" version="1">\n'
    '  <info event="session_reset">Background work started before this point is no longer tracked.</info>\n'
    "</runtime_context>"
)


def _request(prompt: str, *, authored: list[str] | None, notice_first: bool = True) -> dict:
    parts = [
        {"part_kind": "user-prompt", "content": NOTICE},
        {"part_kind": "user-prompt", "content": prompt},
    ]
    if not notice_first:
        parts.reverse()
    payload: dict = {"kind": "request", "parts": parts}
    if authored is not None:
        payload["metadata"] = {"runtime_user_prompts": authored}
    return {"kind": "model_message", "id": "msg_1", "ts": "2026-10-19T21:34:39+00:00", "payload": payload}


def _user_texts(line: dict) -> list[str]:
    return [m["content"] for m in load_for_ui([line], chat_id="c") if m["role"] == "user"]


def test_notices_ahead_of_the_prompt_do_not_become_the_message() -> None:
    line = _request("Can you check the build?", authored=["Can you check the build?"])
    assert _user_texts(line) == ["Can you check the build?"]


def test_the_prompt_is_found_wherever_the_notice_sits() -> None:
    line = _request("Continue", authored=["Continue"], notice_first=False)
    assert _user_texts(line) == ["Continue"]


def test_a_request_without_the_record_keeps_its_first_prompt() -> None:
    line = _request("Hello", authored=None)
    assert _user_texts(line) == [NOTICE]
