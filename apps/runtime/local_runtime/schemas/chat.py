"""Chat API schemas."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field
from cairnly_sdk.chat import FeedbackReason

from local_runtime.schemas.common import ClientContext, ComposerPreferences, LocalToolSummary


class ChatCreateRequest(BaseModel):
    """Body for ``POST /api/workspaces/{workspace_id}/chats``.

    All path data — ``workspace_root``, ``cwd``, ``mcp_config_path`` — is owned
    by the workspace row keyed by the URL ``workspace_id``. Don't send any
    of those here.
    """

    title: str | None = None
    # The title stands in until the runtime names the chat from its first
    # prompt, as New Chat's prompt cut short does. Unset, a title is final.
    title_is_placeholder: bool = False
    composer_preferences: ComposerPreferences | None = None
    client_context: ClientContext | None = None
    gateway_url: str | None = None
    user_id: str | None = None
    user_email: str | None = None


class ChatUpdateRequest(BaseModel):
    """Durable chat fields only."""

    title: str | None = None
    # A title sent here is a rename, which the runtime never replaces, unless
    # it is marked as a placeholder (New Chat re-sending its own on a retry).
    title_is_placeholder: bool = False
    is_pinned: bool | None = None
    composer_preferences: ComposerPreferences | None = None
    done: bool | None = None
    """Mark the chat done (or not). Kept as ``extra.done_at`` and written without
    counting as activity, so clients treat a chat as done until anything newer
    happens in it (``updated_at`` moves past ``done_at``)."""


class PromptSuggestionRequest(BaseModel):
    """``POST /chats/{chat_id}/prompt-suggestion``: the reply the client shows last."""

    message_id: str


class PromptSuggestionResponse(BaseModel):
    """The user's likely next prompt after the reply ``message_id``.

    ``prompt`` is null when there is none: no clear next step, a plan awaiting
    review, a reply too old to be worth a call, or one that isn't the chat's
    newest finished reply. A call that fails answers 503 instead, so the
    client can ask again.
    """

    message_id: str
    prompt: str | None = None


class ChatUsageSummary(BaseModel):
    """Cumulative token usage for a chat — read from per-chat ``meta.json``."""

    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0


class ChatNavigationReference(BaseModel):
    """Owned chat identity plus bounded metadata for Desktop navigation."""

    chat_id: str
    workspace_id: str
    chat_url: str
    title: str | None
    status: str
    workspace_root: str
    workspace_key: str | None
    workspace_name: str
    workspace_archived: bool
    archive_updated_at: str | None
    is_manager: bool
    created_at: str
    updated_at: str
    appearance: dict[str, Any] | None = None
    worktree: dict[str, Any] | None = None


ChatListSort = Literal["recent", "created", "name"]
"""How a chat list orders the chats after the pinned ones: by last activity,
by creation, or by title (an untitled chat sorts as "New chat", as clients
show it)."""


class ArchivedChatsPurgeRequest(BaseModel):
    """Body for ``POST /api/chats/archived/purge``: which workspaces' bins to
    empty; leave it out to empty every workspace's."""

    workspace_ids: list[str] | None = None


class ArchivedChatsPurgeResult(BaseModel):
    purged: int


class ChatSummary(BaseModel):
    chat_id: str
    title: str | None = None
    status: str = "active"
    is_pinned: bool = False
    metadata: dict[str, Any] = Field(default_factory=dict)
    extra: dict[str, Any] = Field(default_factory=dict)
    composer_preferences: ComposerPreferences = Field(default_factory=ComposerPreferences)
    client_context: ClientContext = Field(default_factory=ClientContext)
    workspace_id: str | None = None
    workspace_root: str | None = None
    model: str | None = None
    tool_count: int = 0
    local_tools: list[LocalToolSummary] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    cumulative_usage: ChatUsageSummary | None = None
    """Running token totals carried over across reloads. ``None`` for chats
    that haven't completed a turn yet."""
    context_tokens_estimate: int | None = None
    """Last known input-context size (tokens). Drives the chat composer's
    context-utilization indicator."""
    background_task_count: int = 0
    """Running background tasks (run_in_background shells) for this chat. Only
    meaningful while the agent is live (in-memory); 0 once it is gone."""
    pending_plan_slug: str | None = None
    """Slug of the plan currently awaiting user review, if any."""
    created_at: datetime | None = None
    updated_at: datetime | None = None


class ChatMessageRecord(BaseModel):
    message_id: str
    chat_id: str
    role: str
    content: str = ""
    metadata: dict[str, Any] = Field(default_factory=dict)
    parent_message_id: str | None = None
    sequence: int | None = None
    variant_count: int = 1
    variant_position: int | None = None
    content_parts: list[dict[str, Any]] | None = None
    service_name: str | None = None
    model_name: str | None = None
    finish_reason: str | None = None
    error: str | None = None
    """Why the turn failed, for an assistant record whose turn did not finish."""
    paused_ms: int | None = None
    """How long a resumed turn spent stopped, left out of its work time."""
    continued_by: str | None = None
    """The hidden prompt of a resume still running, on the record it continues."""
    usage: dict[str, Any] | None = None
    request_params: dict[str, Any] | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None


class ChatShare(BaseModel):
    """A chat's read-only snapshot published to the web client."""

    share_id: str
    url: str
    title: str
    message_count: int
    created_at: datetime
    updated_at: datetime
    # The link stops working at expires_at unless it is updated again. Optional
    # so an older web client without retention still parses.
    expires_at: datetime | None = None
    expired: bool = False


class ChatShareStatus(BaseModel):
    share: ChatShare | None = None


class PendingInteractionView(BaseModel):
    """A "turn suspended awaiting the client" surfaced on chat reload —
    unified across approvals, external calls, and elicitation.

    Mirrors the live snapshot's ``pending_deferred`` so a client that (re)opened
    the chat can re-render the same card and respond (the response drives the
    live future, or — for approvals — the durable restart-resume path). Today
    only ``kind="approval"`` is populated durably."""

    kind: str = "approval"
    request_id: str | None = None
    tool_calls: list[dict[str, Any]] = Field(default_factory=list)
    payload: dict[str, Any] = Field(default_factory=dict)


class ChatRecord(ChatSummary):
    messages: list[ChatMessageRecord] = Field(default_factory=list)
    pending_deferred: PendingInteractionView | None = None
    # Snapshot of the live agent's background shells (run_in_background) so a
    # reopened/refreshed chat hydrates the Background-tasks panel immediately,
    # rather than waiting for the periodic poll's next change event. Same shape
    # the ``background_tasks`` stream event carries. Empty when no resident agent.
    background_tasks: list[dict[str, Any]] = Field(default_factory=list)
    task_monitors: list[dict[str, Any]] = Field(default_factory=list)
    subagent_tasks: list[dict[str, Any]] = Field(default_factory=list)
    task_elicitations: list[dict[str, Any]] = Field(default_factory=list)
    # Background work an earlier Runtime process was running when it stopped.
    interrupted_tasks: list[dict[str, Any]] = Field(default_factory=list)
    history_before: str | None = None
    """When ``messages`` are only the newest turns (``?turns=``), the cursor
    for the turns before them (``GET .../history?before=``). ``None`` when
    ``messages`` start at the beginning of the chat."""


class ChatHistoryPage(BaseModel):
    """Turns before a history cursor, oldest first."""

    messages: list[ChatMessageRecord] = Field(default_factory=list)
    before: str | None = None
    """The cursor for the turns before these; ``None`` at the chat's start."""


class CreateChatMessageRequest(BaseModel):
    prompt: str | None = None
    parent_message_id: str | None = None
    mode: Literal["append", "edit", "regenerate"] = "append"
    harness_mode: str | None = None
    llm_id: str | None = None
    extra_tool_server_ids: list[str] | None = None


class MessageFeedbackRequest(BaseModel):
    rating: Literal["up", "down"]
    reason: FeedbackReason | None = None
    reasons: list[FeedbackReason] | None = None
    original_feedback: str | None = None
    surface: str | None = None
    feedback_source: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


class MessageFeedbackResponse(BaseModel):
    feedback_id: str
    chat_id: str
    message_id: str
    user_id: str
    rating: Literal["up", "down"]
    surface: str | None = None
    feedback_source: str | None = None
    reason: FeedbackReason | None = None
    reasons: list[FeedbackReason] | None = None
    original_feedback: str | None = None
    sanitized_feedback: str | None = None
    translated_feedback: str | None = None
    feedback_language: str | None = None
    translation_status: str = "not_requested"
    pii_redaction_status: str = "not_required_metadata_only"
    pii_entities: list[str] = Field(default_factory=list)
    model_name: str | None = None
    service_name: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime | None = None
    updated_at: datetime | None = None


class ForkChatRequest(BaseModel):
    fork_at_message_id: str


class GoalSetRequest(BaseModel):
    """``POST /chats/{chat_id}/goal``: the completion condition to work toward.

    ``max_rounds`` and ``max_tokens`` are both optional. Omitting ``max_rounds``
    takes the runtime default; omitting ``max_tokens`` means no token budget,
    and the round cap is the only bound. The condition is capped at
    ``MAX_OBJECTIVE_CHARS`` by the session layer, which rejects a blank or
    oversized one with 422, as it does a non-positive bound.
    """

    condition: str
    max_rounds: int | None = None
    max_tokens: int | None = None


class GoalUpdateRequest(BaseModel):
    """``PATCH /chats/{chat_id}/goal``: edit the goal in place.

    ``goal_id`` is the goal the client was showing, so an edit cannot land on a
    goal set since (409). A field left out is unchanged; ``max_tokens: null``
    removes the token budget.
    """

    goal_id: str
    condition: str | None = None
    max_rounds: int | None = None
    max_tokens: int | None = None


class GoalResumeRequest(BaseModel):
    """``POST /chats/{chat_id}/goal/resume``: optionally a new token budget.

    Raising the budget on resume is the one affordance Codex's goal mode is
    missing — a goal that reaches its budget there cannot be given more and
    carried on, so the objective has to be re-created and its history is lost.
    Omitting the field keeps whatever budget the goal already had.
    """

    max_tokens: int | None = None


class GoalStatus(BaseModel):
    """A chat's goal as the client renders it.

    ``armed`` is deliberately separate from ``phase``: a goal restored from
    disk is ``active`` but not armed, so nothing runs until the user resumes
    it in this process. A client that showed only the phase would claim a run
    was in progress when nothing was happening.
    """

    id: str
    objective: str
    phase: str
    rounds: int
    max_rounds: int
    rounds_left: int
    no_progress_rounds: int
    failed_evaluations: int
    tokens_spent: int
    max_tokens: int | None = None
    waiting_on_work: bool = False
    elapsed_seconds: int = 0
    blocked_reason: str | None = None
    last_verdict: dict[str, Any] | None = None
    created_at: str
    armed: bool
    runnable: bool


class GoalStatusResponse(BaseModel):
    """``goal`` is null when the chat has never had one, or after a clear."""

    goal: GoalStatus | None = None


ChatContextCategoryId = Literal[
    "messages",
    "system_prompt",
    "system_tools",
    "mcp_tools",
    "memory",
    "skills",
    "mcp_instructions",
]


class ChatContextCategory(BaseModel):
    id: ChatContextCategoryId
    tokens: int
    # How many tools, for the tool categories.
    count: int | None = None


class ChatContextMcpServer(BaseModel):
    server: str
    tools: int
    tokens: int


class ChatContextBreakdown(BaseModel):
    """What fills a chat's context, as of its last measured request."""

    context_window: int | None = None
    used_tokens: int = 0
    # Where automatic compaction starts; ``None`` without a window.
    auto_compact_tokens: int | None = None
    # False until a request was measured: then only the total is known.
    measured: bool = False
    # The provider's input count for the last request, and the part of it
    # served from its prompt cache.
    request_tokens: int | None = None
    cached_tokens: int | None = None
    categories: list[ChatContextCategory] = Field(default_factory=list)
    mcp_servers: list[ChatContextMcpServer] = Field(default_factory=list)
