"""Bounded OpenAI-compatible chat completions on Runtime's HTTP transport."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

import httpx2

from local_runtime.bots.config import ChatCompletionsBot
from local_runtime.bots.errors import BotError
from local_runtime.bots.streaming import MAX_FRAME_BYTES, MAX_REPLY_CHARS, _protocol, _sse_data
from local_runtime.network.http import make_http_client


def _choice(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict) or payload.get("error"):
        raise _protocol()
    choices = payload.get("choices")
    if not isinstance(choices, list):
        raise _protocol()
    return next(
        (item for item in choices if isinstance(item, dict) and item.get("index", 0) == 0), {}
    )


async def completion_texts(
    bot: ChatCompletionsBot, messages: list[dict[str, str]], api_key: str | None
) -> AsyncIterator[str]:
    headers = {"Accept": "text/event-stream, application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    body: dict[str, Any] = {"messages": messages, "stream": True}
    if bot.model:
        body["model"] = bot.model
    try:
        timeout = httpx2.Timeout(connect=10, read=min(45, bot.timeout_seconds), write=15, pool=10)
        async with make_http_client(timeout=timeout, follow_redirects=False) as client:
            async with client.stream(
                "POST", bot.endpoint_url, headers=headers, json=body
            ) as response:
                if response.status_code in {401, 403}:
                    raise BotError(
                        403,
                        "bots_endpoint_auth",
                        "This bot's access credentials were rejected. Ask your administrator to check its configuration.",
                    )
                if response.status_code == 429:
                    raise BotError(
                        429,
                        "bots_endpoint_rate_limited",
                        "This bot is receiving too many requests. Try again shortly.",
                    )
                if not response.is_success:
                    raise BotError(
                        502,
                        "bots_endpoint_unavailable",
                        "The bot endpoint could not complete this request.",
                    )
                content_type = response.headers.get("Content-Type", "").lower()
                if "application/json" in content_type:
                    content = bytearray()
                    async for chunk in response.aiter_bytes():
                        content.extend(chunk)
                        if len(content) > MAX_FRAME_BYTES:
                            raise _protocol()
                    try:
                        choice = _choice(json.loads(content))
                    except (ValueError, RecursionError):
                        raise _protocol() from None
                    message = choice.get("message")
                    if (
                        not isinstance(message, dict)
                        or message.get("tool_calls")
                        or message.get("function_call")
                    ):
                        raise _protocol()
                    text = message.get("content") or message.get("refusal")
                    if not isinstance(text, str) or not text:
                        raise _protocol()
                    if len(text) > MAX_REPLY_CHARS:
                        raise BotError(
                            502, "bots_reply_too_large", "The bot reply exceeded its size limit."
                        )
                    yield text
                    return
                if "text/event-stream" not in content_type:
                    raise _protocol()
                finished = emitted = False
                size = 0
                async for frame in _sse_data(response):
                    if frame == "[DONE]":
                        if not emitted:
                            raise _protocol()
                        return
                    try:
                        choice = _choice(json.loads(frame))
                    except (ValueError, RecursionError):
                        raise _protocol() from None
                    if not choice:
                        continue  # Usage-only/heartbeat chunks have no choices.
                    delta = choice.get("delta")
                    if (
                        not isinstance(delta, dict)
                        or delta.get("tool_calls")
                        or delta.get("function_call")
                    ):
                        raise _protocol()
                    text = delta.get("content") or delta.get("refusal")
                    if text is not None and not isinstance(text, str):
                        raise _protocol()
                    if text:
                        size += len(text)
                        if size > MAX_REPLY_CHARS:
                            raise BotError(
                                502,
                                "bots_reply_too_large",
                                "The bot reply exceeded its size limit.",
                            )
                        emitted = True
                        yield text
                    reason = choice.get("finish_reason")
                    if reason in {"tool_calls", "function_call", "content_filter"}:
                        raise _protocol()
                    finished = finished or reason in {"stop", "length"}
                if not finished or not emitted:
                    raise _protocol()
    except httpx2.TimeoutException:
        raise BotError(
            504, "bots_endpoint_timeout", "The bot did not reply in time. You can retry this reply."
        ) from None
    except httpx2.HTTPError:
        raise BotError(
            502, "bots_endpoint_unavailable", "The bot endpoint is unavailable. Try again shortly."
        ) from None
