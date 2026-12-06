"""Small structured questions to a chat's own model, asked beside its turns.

Chat titles and next-prompt suggestions each ask the chat's own model, in the
chat's own privacy mode, one short question about the conversation and take a
schema-checked answer. This holds what they share: picking that model, the
call itself, and the text helpers for what goes in and comes out.
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Callable, Mapping
from typing import TYPE_CHECKING, Any

import structlog
from pydantic import BaseModel
from pydantic_ai import Agent, ToolOutput
from pydantic_ai.settings import ModelSettings
from cairnly_sdk.chat.scratchpad import find_scratch_tokens

from local_runtime.composer import normalize_composer_preferences, normalize_optional_identifier

if TYPE_CHECKING:
    from local_runtime.llm.registry import LlmRegistry


logger = structlog.get_logger(__name__)

SIDE_CALL_TIMEOUT_SECONDS = 20.0
# The answers are a handful of tokens; the rest is room for a reasoning model
# to think before it answers, which counts against the cap on some providers.
#
# 512 was not enough room. On a high-reasoning model the thinking consumed the
# whole cap and the call came back "Model token limit (512) exceeded before any
# response was generated" -- every goal evaluation failing, on every round, for
# anyone whose chat model reasons before answering.
#
# A cap is not a reservation: a short answer is billed as a short answer, so
# raising this costs nothing in the ordinary case and only buys headroom in the
# case that was failing outright.
_SIDE_CALL_MAX_TOKENS = 4_096


# The marks a model wraps a whole answer in, each with its closing mark.
_WRAPPING = {
    '"': '"',
    "'": "'",
    "“": "”",
    "‘": "’",
    "「": "」",
    "『": "』",
    "`": "`",
    "*": "*",
    "_": "_",
}
_HEADING = re.compile(r"^#{1,6}\s+")


async def chat_model(
    registry: LlmRegistry, metadata: Mapping[str, Any] | None
) -> tuple[str, Any] | None:
    """The chat's own model as ``(llm_id, model)``, or None with none selected.

    It is built in the chat's own privacy mode, so an incognito chat's
    conversation never leaves the incognito catalog for a side question.
    """
    preferences = normalize_composer_preferences((metadata or {}).get("composer_preferences"))
    if preferences.harness_id != "cairnly":
        return None
    llm_id = normalize_optional_identifier(preferences.llm_id)
    if llm_id is None:
        return None
    return llm_id, await registry.build_model(llm_id, incognito=preferences.incognito)


async def ask_structured[OutputT: BaseModel](
    model: Any,
    *,
    instructions: str,
    request: str,
    output_type: type[OutputT],
    tool_name: str,
    on_usage: Callable[[int], None] | None = None,
) -> OutputT:
    """Ask ``model`` one question and take the answer as ``output_type``.

    The answer comes back as a tool call validated against the schema, the way
    the auto-review verdict does on the same models, with one more try when a
    reply doesn't fit. The whole exchange, retry included, is time-bounded.
    """
    agent = Agent(
        model,
        system_prompt=instructions,
        output_type=ToolOutput(output_type, name=tool_name),
        retries=1,
        model_settings=ModelSettings(
            max_tokens=_SIDE_CALL_MAX_TOKENS,
            # The same conversation should get the same answer.
            temperature=0.0,
            timeout=SIDE_CALL_TIMEOUT_SECONDS,
        ),
    )
    async with asyncio.timeout(SIDE_CALL_TIMEOUT_SECONDS):
        result = await agent.run(request)
    if on_usage is not None:
        # `usage` is a property on this pydantic-ai version, not a method, and
        # a side call must not fail over its own bookkeeping -- the answer is
        # already in hand by here.
        try:
            on_usage(int(getattr(result.usage, "total_tokens", 0) or 0))
        except Exception:
            logger.debug("side_call.usage_unavailable", exc_info=True)
    return result.output


def visible_text(text: str) -> str:
    """``text`` as a reader sees it, on one line.

    Scratchpad tokens name attachments by id, not by meaning, so they are
    dropped; whitespace is collapsed.
    """
    for start, end, _ref in reversed(find_scratch_tokens(text)):
        text = text[:start] + text[end:]
    return " ".join(text.split())


def unwrap(text: str) -> str:
    """``text`` without the marks a model wraps a whole answer in.

    Quotes, bold or italics, or a code span around all of it come off, and
    so does a leading markdown heading marker. Marks the words use stay: a
    code span inside a sentence, or quotes around single words as in
    ``'Save' or 'Cancel'``, are left as they are.
    """
    text = _HEADING.sub("", text.strip())
    while text:
        opening = text[0]
        closing = _WRAPPING.get(opening)
        if closing is None:
            break
        # A symmetric mark wraps as a run: ** around bold, __ around italics.
        width = len(text) - len(text.lstrip(opening)) if closing == opening else 1
        if len(text) <= 2 * width or not text.endswith(closing * width):
            break
        inner = text[width:-width]
        if opening in inner or closing in inner:
            break
        text = inner.strip()
    return text


def shorten(text: str, limit: int) -> str:
    """``text`` cut to ``limit`` characters, between words where it can be."""
    if len(text) <= limit:
        return text
    cut = text[:limit]
    space = cut.rfind(" ")
    return (cut[:space] if space >= limit // 2 else cut).rstrip(" ,，;；:：")
