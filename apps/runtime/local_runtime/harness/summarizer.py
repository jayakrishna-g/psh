"""Summaries of the whole history, not just its end.

The upstream processor formats the history and then keeps only its last
``trim_tokens_to_summarize * 4`` characters (16,000 by default), so a
compaction summary was written from the final few thousand tokens of a chat
that could hold hundreds of thousands. Its formatter also drops the text of a
prompt sent with an attachment.

This one formats every message and, when the history does not fit one summary
request, summarizes it in consecutive parts and then merges those summaries.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.context_tokens import estimate_text_tokens
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    SystemPromptPart,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai_summarization import SummarizationProcessor

# Tool output is evidence, not conversation: its head is enough to say what a
# call found, as upstream does.
_TOOL_RETURN_CHARS = 500
# Share of the summary model's window one request may fill with history; the
# rest is the summary prompt and the summary itself.
_INPUT_SHARE = 0.6
_DEFAULT_INPUT_TOKENS = 100_000
_MIN_INPUT_TOKENS = 4_000
# Merging part summaries can itself need parts; this bounds that recursion.
_MAX_MERGE_ROUNDS = 4

_PART_NOTE = (
    "This is part {index} of {count} of the conversation, oldest first. "
    "Summarize this part; it will be merged with the summaries of the other parts."
)
_MERGE_NOTE = (
    "These are summaries of consecutive parts of one conversation, oldest first. "
    "Merge them into a single summary of the whole conversation."
)


@dataclass
class RuntimeSummarizationProcessor(SummarizationProcessor):
    """Upstream's processor, summarizing the whole history it is given."""

    trim_tokens_to_summarize: int | None = None

    async def _create_summary(
        self,
        messages_to_summarize: list[ModelMessage],
        focus: str | None = None,
    ) -> str:
        if not messages_to_summarize:
            return "No previous conversation history."
        budget = self._input_budget()
        entries = [entry for message in messages_to_summarize for entry in format_message(message)]
        chunks = pack_entries(entries, budget)
        if len(chunks) == 1:
            return await self._summarize_text(chunks[0], focus)
        partials = [
            await self._summarize_text(chunk, focus, _PART_NOTE.format(index=index, count=len(chunks)))
            for index, chunk in enumerate(chunks, 1)
        ]
        for _ in range(_MAX_MERGE_ROUNDS):
            chunks = pack_entries(partials, budget)
            if len(chunks) == 1:
                return await self._summarize_text(chunks[0], focus, _MERGE_NOTE)
            partials = [await self._summarize_text(chunk, focus, _MERGE_NOTE) for chunk in chunks]
        return "\n\n".join(partials)

    def _input_budget(self) -> int:
        window = self.max_input_tokens or _DEFAULT_INPUT_TOKENS
        return max(_MIN_INPUT_TOKENS, int(window * _INPUT_SHARE))

    async def _summarize_text(self, text: str, focus: str | None, note: str | None = None) -> str:
        prompt = self.summary_prompt.format(messages=text)
        if note:
            prompt = f"{prompt}\n\n{note}"
        if focus:
            prompt = (
                f"{prompt}\n\n<focus>\n"
                f"Prioritize information related to this focus topic: {focus}\n"
                "</focus>"
            )
        result = await self._get_summarization_agent().run(prompt)
        return result.output.strip()


def processor_like(processor: SummarizationProcessor) -> RuntimeSummarizationProcessor:
    """``processor``'s settings in a processor that summarizes the whole history."""
    return RuntimeSummarizationProcessor(
        model=processor.model,
        trigger=processor.trigger,
        keep=processor.keep,
        token_counter=processor.token_counter,
        summary_prompt=processor.summary_prompt,
        max_input_tokens=processor.max_input_tokens,
    )


def format_message(message: ModelMessage) -> list[str]:
    """One line per part worth summarizing: what was said, asked and found."""
    lines: list[str] = []
    if isinstance(message, ModelRequest):
        for part in message.parts:
            if isinstance(part, UserPromptPart):
                text = _user_text(part.content)
                if text:
                    lines.append(f"User: {text}")
            elif isinstance(part, SystemPromptPart):
                lines.append(f"System: {part.content}")
            elif isinstance(part, ToolReturnPart):
                lines.append(f"Tool [{part.tool_name}]: {_tool_text(part)}")
    elif isinstance(message, ModelResponse):
        for response_part in message.parts:
            if isinstance(response_part, TextPart):
                lines.append(f"Assistant: {response_part.content}")
            elif isinstance(response_part, ToolCallPart):
                lines.append(f"Tool Call [{response_part.tool_name}]: {response_part.args}")
    return lines


def pack_entries(entries: Sequence[str], budget: int) -> list[str]:
    """Consecutive entries joined into chunks of at most ``budget`` tokens each.

    An entry larger than a whole chunk keeps its head and its tail.
    """
    chunks: list[str] = []
    current: list[str] = []
    used = 0
    for entry in entries:
        tokens = estimate_text_tokens(entry)
        if tokens > budget:
            entry = _shorten(entry, budget)
            tokens = estimate_text_tokens(entry)
        if current and used + tokens > budget:
            chunks.append("\n".join(current))
            current, used = [], 0
        current.append(entry)
        used += tokens
    if current or not chunks:
        chunks.append("\n".join(current))
    return chunks


def _shorten(entry: str, budget: int) -> str:
    # Characters per token of this entry, so the cut lands near the budget.
    ratio = len(entry) / max(1, estimate_text_tokens(entry))
    keep = max(1, int(budget * ratio * 0.9) // 2)
    omitted = len(entry) - 2 * keep
    return f"{entry[:keep]}\n[… {omitted} characters omitted …]\n{entry[-keep:]}"


def _user_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    pieces: list[str] = []
    for item in content:
        if isinstance(item, str):
            pieces.append(item)
        elif isinstance(item, dict) and isinstance(item.get("text"), str):
            pieces.append(item["text"])
        else:
            pieces.append(f"[{_attachment_kind(item)}]")
    return " ".join(piece for piece in pieces if piece)


def _tool_text(part: ToolReturnPart) -> str:
    text = part.model_response_str()
    if len(text) > _TOOL_RETURN_CHARS:
        text = f"{text[:_TOOL_RETURN_CHARS]}..."
    files = len(part.files)
    if files:
        text = f"{text} [{files} attached file{'s' if files != 1 else ''}]"
    return text


def _attachment_kind(item: Any) -> str:
    media_type = getattr(item, "media_type", "") or ""
    if media_type.startswith("image/"):
        return "image"
    return "attachment"
