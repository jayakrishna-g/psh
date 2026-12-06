"""Name a chat from its first request, with the chat's own model.

New Chat creates a chat titled with its prompt cut short and marks that title
a placeholder; a chat created without a title (CLI, VS Code) counts as one too.
Once the first prompt is durable, the runtime asks the chat's own model, in the
chat's own privacy mode, for a short title and swaps it in, unless the chat was
named meanwhile. Clients hear about it through ``chat_title_updated``. Any
failure keeps the placeholder: a title is never worth failing a turn for.
"""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

import structlog
from pydantic import BaseModel, Field

from local_runtime.chat.side_calls import ask_structured, chat_model, shorten, visible_text
from local_runtime.event_bus.publisher import DomainPublisher
from local_runtime.schemas.chat_title_events import ChatTitleGenerated

if TYPE_CHECKING:
    from local_runtime.llm.registry import LlmRegistry
    from local_runtime.persistence.sql.chat_store import SqliteChatStore

logger = structlog.get_logger(__name__)

#: Where a chat's title came from, kept in ``metadata["title_source"]``.
TITLE_SOURCE_KEY = "title_source"
#: A stand-in the runtime may replace, such as New Chat's prompt cut short.
TITLE_PLACEHOLDER = "placeholder"
#: Written by the runtime from the chat's first request.
TITLE_GENERATED = "generated"
#: Set by a rename; never replaced.
TITLE_USER = "user"

TITLE_MAX_LENGTH = 60
# A title needs no more of the request than its opening.
_REQUEST_LIMIT = 2_000

TITLE_SYSTEM_PROMPT = """\
You name conversations. Give the conversation that starts with the user's \
message a title: three to six words saying what it is about, in the language \
of the message.\
"""


class ChatTitle(BaseModel):
    """The title the model gives a conversation, returned through a tool call."""

    title: str = Field(
        description=(
            "Three to six words saying what the conversation is about, in the "
            "language of the user's message, with no quotes and no closing punctuation."
        ),
    )


_WRAPPERS = "\"'“”‘’「」『』《》`*_#"
_CLOSING = ".。!！?？,，;；:：…"


def title_is_placeholder(title: str | None, metadata: Mapping[str, Any] | None) -> bool:
    """Whether the runtime may replace this title with a generated one.

    A marked placeholder may be replaced; a generated or user-set title may
    not. Without a marker only an untitled chat qualifies: a title given at
    creation (MR Hub, the Pet, a fork) was chosen on purpose.
    """
    source = (metadata or {}).get(TITLE_SOURCE_KEY)
    if source is not None:
        return source == TITLE_PLACEHOLDER
    return not (title or "").strip()


def may_generate_title(title: str | None, metadata: Mapping[str, Any] | None) -> bool:
    """Whether a chat should get a generated title.

    Its title must still be a placeholder, and its name must not come from
    elsewhere: a fork keeps its source's, the Daily Brief names its own chats,
    and SDK callers name theirs or choose not to.
    """
    meta = metadata or {}
    if meta.get("forked_from_id") or meta.get("cairnly_internal_purpose") or meta.get("cairnly_runtime"):
        return False
    return title_is_placeholder(title, meta)


def title_request_text(prompt: str) -> str | None:
    """The request as the title model sees it: its visible text, opening only."""
    return visible_text(prompt)[:_REQUEST_LIMIT] or None


def clean_title(title: str) -> str | None:
    """The model's title tidied, or None when nothing usable is left.

    The schema keeps the reply to a title; this keeps the title to what the
    sidebar shows: no wrapping quotes, markdown or closing punctuation, one
    line, at most ``TITLE_MAX_LENGTH`` characters cut between words where it
    can be.
    """
    title = " ".join(title.strip().strip(_WRAPPERS).rstrip(_CLOSING).strip(_WRAPPERS).split())
    return shorten(title, TITLE_MAX_LENGTH).rstrip(_CLOSING + " ") or None


async def generate_title(model: Any, request: str) -> str | None:
    """Ask ``model`` for a title for a conversation that starts with ``request``."""
    answer = await ask_structured(
        model,
        instructions=TITLE_SYSTEM_PROMPT,
        request=request,
        output_type=ChatTitle,
        tool_name="name_conversation",
    )
    return clean_title(answer.title)


class ChatTitlePublisher(DomainPublisher):
    def generated(self, *, workspace_id: str, chat_id: str, title: str) -> ChatTitleGenerated:
        return self._emit(
            ChatTitleGenerated(
                scope_key=chat_id,
                workspace_id=workspace_id,
                chat_id=chat_id,
                title=title,
            )
        )


class ChatTitler:
    """Names chats in the background once their first prompt is durable.

    A chat is tried at most once per runtime run, so a model that fails keeps
    its placeholder rather than costing a call on every prompt.
    """

    def __init__(
        self,
        *,
        store: SqliteChatStore,
        llm_registry: LlmRegistry,
        publisher: ChatTitlePublisher,
        enabled: bool = True,
    ) -> None:
        self._store = store
        self._llm_registry = llm_registry
        self._publisher = publisher
        self._enabled = enabled
        self._tried: set[str] = set()
        # Strong refs so a running job isn't garbage-collected mid-call.
        self._tasks: set[asyncio.Task[None]] = set()

    def prompt_committed(self, chat_id: str, prompt: str | None) -> None:
        """Name the chat from this prompt, unless it has been tried already."""
        if not self._enabled or not (prompt or "").strip() or chat_id in self._tried:
            return
        self._tried.add(chat_id)
        # A fresh context: the job must not inherit the turn's stream or retry
        # budget, or its model call would surface in the chat's own stream.
        task = asyncio.get_running_loop().create_task(
            self._name(chat_id, prompt or ""),
            name=f"chat-title:{chat_id}",
            context=contextvars.Context(),
        )
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _name(self, chat_id: str, prompt: str) -> None:
        try:
            chat = await self._store.get_chat_by_id(chat_id)
            if not may_generate_title(chat.title, chat.metadata):
                return
            request = title_request_text(prompt)
            if request is None:
                return
            resolved = await chat_model(self._llm_registry, chat.metadata)
            if resolved is None:
                return
            llm_id, model = resolved
            title = await generate_title(model, request)
            if title is None:
                return
            renamed = await self._store.replace_title_if(
                chat_id,
                title,
                when=may_generate_title,
                metadata_updates={TITLE_SOURCE_KEY: TITLE_GENERATED},
            )
            if renamed is None:
                return
            _owner, workspace_id = await self._store.get_chat_ownership(chat_id)
            self._publisher.generated(workspace_id=workspace_id, chat_id=chat_id, title=title)
            logger.info("chat_title_generated", chat_id=chat_id, llm_id=llm_id)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # a title is never worth failing anything for
            logger.warning("chat_title_failed", chat_id=chat_id, error=str(exc))

    async def close(self) -> None:
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
