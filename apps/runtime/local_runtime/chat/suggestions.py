"""Suggest the user's next prompt from a chat's latest exchange and earlier prompts.

Desktop asks once a reply has finished in an open chat, naming that reply,
and offers the answer as the empty composer's placeholder, which Tab fills
in. The chat's own model answers, in the chat's own privacy mode. The answer
is cached on the chat against that reply, so asking again (another window,
reopening the chat) costs no second call and reads no history, and a newer
reply gets its own. Only a reply that finished recently is worth a call: a
chat opened long after its last turn shows a cached suggestion or none, and
a reply that leaves a plan awaiting review gets none. A reply that leaves no
clear next step yields none, which is cached too. A call that fails raises
:class:`SuggestionUnavailable` and caches nothing, so a later ask tries again.
"""

from __future__ import annotations

import asyncio
import contextvars
import re
import string
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

import structlog
from pydantic import BaseModel, ConfigDict, Field

from local_runtime.chat.side_calls import (
    ask_structured,
    chat_model,
    shorten,
    unwrap,
    visible_text,
)
from local_runtime.persistence.chat.history_codec import load_for_ui

if TYPE_CHECKING:
    from cairnly_sdk.chat import Chat

    from local_runtime.llm.registry import LlmRegistry
    from local_runtime.persistence.chat.chat_metadata import ChatMetadata, ChatMetadataFileStore
    from local_runtime.persistence.chat.message_store import MessageStore
    from local_runtime.persistence.sql.chat_store import SqliteChatStore

logger = structlog.get_logger(__name__)

#: Where the latest suggestion is cached: ``extra[SUGGESTION_KEY]`` holds
#: ``{"message_id": <reply>, "prompt": <text or None>}``.
SUGGESTION_KEY = "prompt_suggestion"
SUGGESTION_MAX_LENGTH = 160
#: How long after a reply finishes it is still worth a call.
SUGGESTION_FRESH_FOR = timedelta(minutes=15)
# The prompts before the latest give the conversation's direction; a few dozen
# recent ones, each cut short (a pasted log says little past its opening),
# keep a long chat's call small.
_EARLIER_PROMPTS = 20
_EARLIER_PROMPT_LIMIT = 1_000
# Turns that did not finish: no next step to suggest from.
_UNFINISHED = frozenset({"error", "user_stopped", "interrupted"})
# A reply's work, as opposed to its answer.
_WORK_PARTS = frozenset({"tool-call", "tool-result", "reasoning"})
_WORD = re.compile(r"\w")
# Some models write their "no prompt" as text in the field, not as JSON null.
_NO_PROMPT = frozenset({"null", "none", "nil", "n/a", "undefined"})

SUGGESTION_SYSTEM_PROMPT = """\
You suggest what the user will most likely ask next. Read the user's earlier \
prompts in the chat for where the conversation is going, then their last \
message and the assistant's final answer to it, and write the user's next \
message the way the user would type it: one short instruction or question, at \
most fifteen words, in the language of the user's messages. Prefer the next \
step the answer offers or leaves open. Return no prompt when the work looks \
done, or when only the user can answer, such as a choice they must make or \
details only they know.\
"""


class NextPrompt(BaseModel):
    """The suggestion the model gives, returned through a tool call."""

    # A call naming some other field is a malformed answer, worth the retry,
    # not "no next step".
    model_config = ConfigDict(extra="forbid")

    prompt: str | None = Field(
        default=None,
        description=(
            "The user's likely next message, as they would type it, or null when "
            "there is no clear next step."
        ),
    )


@dataclass(frozen=True)
class PromptSuggestion:
    """The suggestion for the reply ``message_id``; ``prompt`` is None when there is none."""

    message_id: str
    prompt: str | None = None


class SuggestionUnavailable(Exception):
    """The model couldn't be asked; nothing was cached, so a later ask tries again."""


@dataclass(frozen=True)
class Exchange:
    """The newest finished reply, the prompt it answers, and the prompts before it."""

    earlier_prompts: tuple[str, ...]
    prompt: str
    reply: Mapping[str, Any]


@dataclass(frozen=True)
class _Ask:
    """What a call about the newest finished reply needs, without the history it came from."""

    message_id: str
    finished_at: object
    request: str | None


def latest_exchange(records: Sequence[dict[str, Any]]) -> Exchange | None:
    """The chat's newest finished exchange, with the user's earlier prompts.

    Notices after the reply (a compaction, a model switch) don't count. None
    while the chat ends on a prompt still waiting for its reply, or on a turn
    that failed or was stopped.
    """
    reply: dict[str, Any] | None = None
    for index in range(len(records) - 1, -1, -1):
        record = records[index]
        role = record.get("role")
        if role == "assistant" and reply is None:
            if record.get("finish_reason") in _UNFINISHED:
                return None
            reply = record
        elif role == "user":
            if reply is None:
                return None
            earlier = [
                shorten(text, _EARLIER_PROMPT_LIMIT)
                for earlier_record in records[:index]
                if earlier_record.get("role") == "user"
                and (text := visible_text(str(earlier_record.get("content") or "")))
            ]
            return Exchange(
                earlier_prompts=tuple(earlier[-_EARLIER_PROMPTS:]),
                prompt=str(record.get("content") or ""),
                reply=reply,
            )
    return None


def final_answer(reply: Mapping[str, Any]) -> str:
    """The reply's final answer: its text after the last tool call or reasoning.

    Text the model wrote between tool calls ("Let me check the tests") is
    work, not the answer. A reply that ends on work keeps its last text; one
    saved without parts keeps its whole content.
    """
    parts = [part for part in reply.get("content_parts") or [] if isinstance(part, dict)]
    if not parts:
        return str(reply.get("content") or "").strip()
    trailing: list[str] = []
    for part in reversed(parts):
        if part.get("type") in _WORK_PARTS:
            break
        if part.get("type") == "text":
            trailing.append(str(part.get("text") or ""))
    answer = "".join(reversed(trailing)).strip()
    if answer:
        return answer
    last_text = next(
        (str(part.get("text") or "") for part in reversed(parts) if part.get("type") == "text"),
        "",
    )
    return last_text.strip() or str(reply.get("content") or "").strip()


def suggestion_request_text(exchange: Exchange) -> str | None:
    """The conversation as the suggestion model sees it, or None without an answer.

    The user's earlier prompts give its direction; the latest prompt and the
    full final answer are what the next message follows.
    """
    answer = final_answer(exchange.reply)
    if not answer:
        return None
    sections = []
    if exchange.earlier_prompts:
        sections.append(
            "Earlier prompts in this chat, oldest first:\n"
            + "\n".join(f"- {prompt}" for prompt in exchange.earlier_prompts)
        )
    sections.append(f"User:\n{visible_text(exchange.prompt)}")
    sections.append(f"Assistant's final answer:\n{answer}")
    return "\n\n".join(sections)


def clean_suggestion(prompt: str | None) -> str | None:
    """The model's suggestion tidied, or None when nothing usable is left.

    One line, without quotes or markdown wrapping all of it, at most
    ``SUGGESTION_MAX_LENGTH`` characters cut between words where it can be.
    Unlike a title it keeps its closing punctuation: a question stays one.
    A model that spells out "null" (or "None") means it has no suggestion.
    """
    text = shorten(" ".join(unwrap(prompt or "").split()), SUGGESTION_MAX_LENGTH)
    if text.strip(string.punctuation + " ").casefold() in _NO_PROMPT:
        return None
    return text if _WORD.search(text) else None


def _recent(raw: object, now: datetime) -> bool:
    """Whether the stored time ``raw`` is within ``SUGGESTION_FRESH_FOR`` of ``now``."""
    try:
        when = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return False
    if when.tzinfo is None:
        when = when.replace(tzinfo=UTC)
    return now - when <= SUGGESTION_FRESH_FOR


def _cached(chat: Chat, message_id: str) -> PromptSuggestion | None:
    """The suggestion cached on ``chat`` for the reply ``message_id``, if there is one."""
    cached = (chat.extra or {}).get(SUGGESTION_KEY)
    if not isinstance(cached, dict) or cached.get("message_id") != message_id:
        return None
    prompt = cached.get("prompt")
    return PromptSuggestion(message_id, prompt if isinstance(prompt, str) else None)


def _ask_from_history(lines: list[dict[str, Any]], chat_id: str) -> _Ask | None:
    """What a call about the chat's newest finished reply needs, from its history lines."""
    exchange = latest_exchange(load_for_ui(lines, chat_id=chat_id))
    if exchange is None:
        return None
    reply = exchange.reply
    message_id = str(reply.get("message_id") or "")
    if not message_id:
        return None
    return _Ask(
        message_id=message_id,
        finished_at=reply.get("updated_at") or reply.get("created_at"),
        request=suggestion_request_text(exchange),
    )


class PromptSuggester:
    """Suggests the next prompt for a chat's newest finished reply."""

    def __init__(
        self,
        *,
        store: SqliteChatStore,
        message_store: MessageStore,
        meta_store: ChatMetadataFileStore,
        llm_registry: LlmRegistry,
    ) -> None:
        self._store = store
        self._message_store = message_store
        self._meta_store = meta_store
        self._llm_registry = llm_registry
        # One call per reply, however many windows ask at once.
        self._pending: dict[tuple[str, str], asyncio.Task[str | None]] = {}
        # Counts each chat's committed prompts (see ``cancel``): an ask that
        # sees the count change read history from before the newest prompt.
        self._prompts_committed: dict[str, int] = {}

    async def suggest(
        self, chat_id: str, message_id: str, *, now: datetime | None = None
    ) -> PromptSuggestion:
        """The suggestion for the reply ``message_id`` while it is the chat's newest finished one.

        Raises KeyError for an unknown chat, and SuggestionUnavailable when the
        model couldn't be asked.
        """
        prompts_committed = self._prompts_committed.get(chat_id, 0)
        chat = await self._store.get_chat_by_id(chat_id)
        cached = _cached(chat, message_id)
        if cached is not None:
            return cached
        no_suggestion = PromptSuggestion(message_id)
        now = now or datetime.now(UTC)
        _owner, workspace_id = await self._store.get_chat_ownership(chat_id)
        meta = await self._load_meta(workspace_id, chat_id)
        # A plan awaiting review is the user's next step. And every finished
        # turn stamps meta.json, so an older stamp means no reply is recent
        # enough, without reading the history.
        if meta is not None and (meta.pending_plan_slug or not _recent(meta.updated_at, now)):
            return no_suggestion
        ask = await self._newest_ask(workspace_id, chat_id)
        if ask is None or ask.message_id != message_id or not _recent(ask.finished_at, now):
            return no_suggestion
        if self._prompts_committed.get(chat_id, 0) != prompts_committed:
            # The chat's next prompt came in while its history was read.
            return no_suggestion

        key = (chat_id, message_id)
        task = self._pending.get(key)
        if task is None:
            task = asyncio.create_task(
                self._generate(chat_id, message_id, ask.request),
                name=f"prompt-suggestion:{chat_id}",
                # Shared by every ask, so it carries none of their request contexts.
                context=contextvars.Context(),
            )
            self._pending[key] = task
            task.add_done_callback(lambda done: self._forget(key, done))
        # Shielded: a client that stops waiting doesn't cancel the call the
        # next ask (or another window) will read.
        try:
            prompt = await asyncio.shield(task)
        except asyncio.CancelledError:
            if not task.cancelled():
                raise
            # The chat moved on to its next prompt (see ``cancel``).
            return no_suggestion
        return PromptSuggestion(message_id, prompt)

    def cancel(self, chat_id: str) -> None:
        """Drop the chat's suggestion in progress: its next prompt is in.

        A suggestion only matters until the user sends something, and a call
        still running would compete with the new turn for the same model. An
        ask still reading history when the prompt came in starts no call.
        """
        self._prompts_committed[chat_id] = self._prompts_committed.get(chat_id, 0) + 1
        for (pending_chat_id, _message_id), task in list(self._pending.items()):
            if pending_chat_id == chat_id:
                task.cancel()

    async def _load_meta(self, workspace_id: str, chat_id: str) -> ChatMetadata | None:
        try:
            return await asyncio.to_thread(
                self._meta_store.load, workspace_id=workspace_id, chat_id=chat_id
            )
        except Exception:  # only a shortcut; the history decides without it
            return None

    async def _newest_ask(self, workspace_id: str, chat_id: str) -> _Ask | None:
        # The history goes out of scope here: only the ask outlives the call.
        lines = await self._message_store.read_ui_history(workspace_id=workspace_id, chat_id=chat_id)
        # Off the loop, like the read: a long chat's history is real work.
        return await asyncio.to_thread(_ask_from_history, lines, chat_id)

    def _forget(self, key: tuple[str, str], task: asyncio.Task[str | None]) -> None:
        if self._pending.get(key) is task:
            del self._pending[key]
        if not task.cancelled():
            # Taken here, so a failure no ask waits for any more isn't reported as unread.
            task.exception()

    async def _generate(self, chat_id: str, message_id: str, request: str | None) -> str | None:
        chat = await self._store.get_chat_by_id(chat_id)
        # Another window's call may have answered since this ask looked.
        cached = _cached(chat, message_id)
        if cached is not None:
            return cached.prompt
        llm_id: str | None = None
        prompt: str | None = None
        if request is not None:
            try:
                resolved = await chat_model(self._llm_registry, chat.metadata)
                if resolved is not None:
                    llm_id, model = resolved
                    answer = await ask_structured(
                        model,
                        instructions=SUGGESTION_SYSTEM_PROMPT,
                        request=request,
                        output_type=NextPrompt,
                        tool_name="suggest_next_prompt",
                    )
                    prompt = clean_suggestion(answer.prompt)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # reported as unavailable, never as an error
                logger.warning("prompt_suggestion_failed", chat_id=chat_id, error=str(exc))
                raise SuggestionUnavailable(chat_id) from exc
        try:
            # Cached even when there is none, so this reply isn't asked about again.
            await self._store.update_extra_quietly(
                chat_id, {SUGGESTION_KEY: {"message_id": message_id, "prompt": prompt}}
            )
        except Exception as exc:  # the suggestion stands; only its cache is lost
            logger.warning("prompt_suggestion_cache_failed", chat_id=chat_id, error=str(exc))
        logger.info("prompt_suggested", chat_id=chat_id, llm_id=llm_id, suggested=prompt is not None)
        return prompt

    async def close(self) -> None:
        tasks = list(self._pending.values())
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._pending.clear()
