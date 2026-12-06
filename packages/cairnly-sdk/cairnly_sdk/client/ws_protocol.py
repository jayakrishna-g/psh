"""WebSocket message protocol for outer agent ↔ client communication.

Defines the bidirectional message types sent over WebSocket between:
- Local runtime / BFF (Python, server side)
- CLI / VSCode / Web frontend (TypeScript, client side)

Server → Client: ``ServerMessage`` (stream events, elicitation requests)
Client → Server: ``ClientMessage`` (prompts, elicitation responses, cancel)

The gateway remains OpenAI-compatible SSE — this protocol is only for
the outer agent ↔ client layer.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from typing import Any, Literal

from pydantic import BaseModel, Field, field_serializer

from cairnly_sdk.chat.scratchpad import ScratchRefInput
from cairnly_sdk.elicitation import ElicitationRequest, ElicitationResponse
from cairnly_sdk.mcp.resources import McpAppInfo

# ---------------------------------------------------------------------------
# Shared stream metadata mixin
# ---------------------------------------------------------------------------


class StreamMeta(BaseModel):
    """Optional stream metadata attached to every server→client event.

    Populated by the ``socketio_adapter`` emit layer when a stream session
    is active.  Clients use ``stream_id`` + ``seq`` for dedupe and resume.
    """

    chat_id: str | None = None
    stream_id: str | None = None
    seq: int | None = None
    submission_id: str | None = None


# ---------------------------------------------------------------------------
# Server → Client messages
# ---------------------------------------------------------------------------


class StatusMessage(StreamMeta):
    type: Literal["status"] = "status"
    status: str | None = None
    message: str | None = None


class TextDeltaMessage(StreamMeta):
    type: Literal["text_delta"] = "text_delta"
    text: str | None = None


class ReasoningDeltaMessage(StreamMeta):
    type: Literal["reasoning_delta"] = "reasoning_delta"
    text: str | None = None


class ToolCallMessage(StreamMeta):
    type: Literal["tool_call"] = "tool_call"
    call_id: str | None = None
    name: str | None = None
    arguments: str | None = None


class ToolCallArgsDeltaMessage(StreamMeta):
    type: Literal["tool_call_args_delta"] = "tool_call_args_delta"
    call_id: str | None = None
    name: str | None = None
    arguments: str | None = None


class ToolResultMessage(StreamMeta):
    type: Literal["tool_result"] = "tool_result"
    call_id: str | None = None
    name: str | None = None
    output: Any = None
    mcp_app: McpAppInfo | None = None
    shell_id: str | None = None


class ToolErrorMessage(StreamMeta):
    type: Literal["tool_error"] = "tool_error"
    call_id: str | None = None
    name: str | None = None
    error: str | None = None


class ElicitationRequestMessage(StreamMeta):
    type: Literal["elicitation_request"] = "elicitation_request"
    elicitation_id: str
    server_alias: str
    mode: Literal["form", "url"] = "form"
    message: str
    requested_schema: dict[str, Any] | None = None
    url: str | None = None

    @classmethod
    def from_request(cls, request: ElicitationRequest) -> ElicitationRequestMessage:
        return cls(**request.model_dump())


class SubAgentEventMessage(StreamMeta):
    """Out-of-band event for sub-agent (Task tool) activity.

    Surfaced in the desktop client's "Sub-agents" panel and as a compact
    inline preview inside the parent's ``task`` tool-call card. Clients
    that don't render sub-agent activity can ignore this message type;
    the parent's main stream is unaffected.
    """

    type: Literal["sub_agent_event"] = "sub_agent_event"
    task_id: str
    parent_tool_call_id: str | None = None
    depth: int = 1
    kind: Literal[
        "task_started",
        "task_completed",
        "task_error",
        "task_aborted",
        "task_status",
        "request_started",
        "request_rollback",
        "text_delta",
        "thinking_delta",
        "tool_call_start",
        "tool_call_args_delta",
        "tool_result",
    ]
    description: str | None = None
    subagent_type: str | None = None
    output: str | None = None
    error: str | None = None
    text: str | None = None
    tool_call_id: str | None = None
    tool_name: str | None = None
    args: str | None = None
    result: str | None = None
    is_error: bool | None = None
    status: Literal["running", "waiting_for_connection", "retrying", "compacting", "awaiting_parent"] | None = None
    message: str | None = None
    retry_attempt: int | None = None
    max_retries: int | None = None


class CommittedMessageMessage(StreamMeta):
    type: Literal["committed_message"] = "committed_message"
    mode: str | None = None
    message: dict[str, Any] | None = None
    user_message: dict[str, Any] | None = None


class PromptCommittedMessage(StreamMeta):
    """The user line and any Scratchpad claim are durably associated."""

    type: Literal["prompt_committed"] = "prompt_committed"
    user_message_id: str
    submission_id: str
    user_content_parts: list[dict[str, Any]] | None = None


class UsageMessage(StreamMeta):
    type: Literal["usage"] = "usage"
    input_tokens: int | None = None
    output_tokens: int | None = None
    total_tokens: int | None = None
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None


class ContextUsageMessage(StreamMeta):
    type: Literal["context_usage"] = "context_usage"
    context_tokens_estimate: int | None = None
    context_window: int | None = None
    context_fraction: float | None = None
    compact_threshold: float | None = None
    will_compact: bool | None = None
    source: str | None = None
    llm_id: str | None = None
    harness_mode: str | None = None


class BackgroundTaskInfo(BaseModel):
    """One background shell (``run_in_background``) for the status panel."""

    shell_id: str
    command: str = ""
    description: str | None = None
    running: bool = False
    exit_code: int | None = None
    started_at: float | None = None
    output: str = ""


class BackgroundTasksMessage(StreamMeta):
    """Per-chat background-task list (run_in_background shells).

    Broadcast on change — including out of turn when a task auto-exits or its
    output grows while the chat is idle — so the UI status panel stays live.
    """

    type: Literal["background_tasks"] = "background_tasks"
    tasks: list[BackgroundTaskInfo] = Field(default_factory=list)
    monitors: list[dict[str, Any]] = Field(default_factory=list)
    subagent_tasks: list[dict[str, Any]] | None = None


class DoneMessage(StreamMeta):
    type: Literal["done"] = "done"


class ErrorMessage(StreamMeta):
    type: Literal["error"] = "error"
    error: str | None = None
    code: str | None = None


# ---------------------------------------------------------------------------
# Stream snapshot & ack payloads
# ---------------------------------------------------------------------------


class StreamSnapshotMessage(BaseModel):
    """Snapshot of the current in-flight stream state.

    Returned by ``resume_stream`` so the client can hydrate the
    assistant turn without replaying every prior delta.
    """

    type: Literal["stream_snapshot"] = "stream_snapshot"
    chat_id: str
    stream_id: str
    submission_id: str | None = None
    seq: int
    status: Literal["streaming", "tool_calling", "eliciting", "awaiting_client", "done", "error"]
    assistant_content: str = ""
    assistant_parts: list[dict[str, Any]] = Field(default_factory=list)
    compactions: list[dict[str, Any]] = Field(default_factory=list)
    last_usage: dict[str, int] | None = None
    last_context_usage: dict[str, Any] | None = None
    recovery_status: dict[str, Any] | None = None
    active_auto_reviews: dict[str, str] = Field(default_factory=dict)
    sub_agent_tasks: dict[str, dict[str, Any]] = Field(default_factory=dict)
    # Unified "turn suspended awaiting the client" (approval | external_call |
    # elicitation) — see ``session.PendingInteraction``.
    pending_deferred: dict[str, Any] | None = None
    active_queue_item: dict[str, Any] | None = None
    error: str | None = None
    error_code: str | None = None
    prompt_committed: bool = False
    user_message_id: str | None = None


class RuntimeTaskReference(BaseModel):
    """Readable identity captured when a monitored task produces an update."""

    task_id: str
    kind: Literal["shell", "subagent"]
    label: str
    event: str
    summary: str


class RuntimeEventMetadata(BaseModel):
    """Server-originated model context with a separate, safe UI description.

    Tags carry no visibility authority. Only internal prompt admission may set
    this metadata; external clients cannot mark their own messages model-only.
    """

    kind: str = Field(min_length=1, max_length=100)
    event_id: str = Field(min_length=1, max_length=100)
    audience: Literal["model"] = "model"
    summary: str = Field(min_length=1, max_length=1000)
    tasks: list[RuntimeTaskReference] | None = None
    # Goal mode's round, step and instruction, which a client draws the turn
    # from (local_runtime.chat.goal.context.goal_runtime_event).
    goal: dict[str, Any] | None = None


class QueuedPrompt(BaseModel):
    """A prompt waiting for the active turn in its chat to finish."""

    queue_id: str
    chat_id: str
    submission_id: str | None = None
    submission_payload_hash: str | None = None
    prompt: str
    runtime_event: RuntimeEventMetadata | None = None

    @field_serializer("prompt")
    def ui_prompt(self, prompt: str) -> str:
        # Queue/stream snapshots are client projections. Admission still uses
        # the original in-memory prompt and durable PromptMessage payload.
        return self.runtime_event.summary if self.runtime_event else prompt

    mode: str = "append"
    parent_message_id: str | None = None
    service: str | None = None
    harness_mode: str | None = None
    llm_id: str | None = None
    extra_tool_server_ids: list[str] = Field(default_factory=list)
    image_urls: list[str] = Field(default_factory=list)
    scratch_draft_id: str | None = None
    scratch_refs: list[ScratchRefInput] = Field(default_factory=list)
    created_at: str
    position: int = 1
    state: Literal["queued", "starting"] = "queued"
    user_message_id: str | None = None
    # Canonical attachment metadata, populated only after durable admission.
    user_content_parts: list[dict[str, Any]] | None = None


class JoinChatAck(BaseModel):
    """Acknowledgement payload for ``join_chat``."""

    status: str = "joined"
    active_stream_id: str | None = None
    queued_prompts: list[QueuedPrompt] = Field(default_factory=list)
    # The user stopped the chat: queued prompts wait for an explicit resume.
    queue_held: bool = False
    active_queue_item: QueuedPrompt | None = None
    snapshot: StreamSnapshotMessage | None = None


class PromptAck(BaseModel):
    """Acknowledgement payload for ``prompt``."""

    accepted: bool
    disposition: Literal["started", "queued"] | None = None
    stream_id: str | None = None
    queue_item: QueuedPrompt | None = None
    submission_id: str | None = None
    duplicate: bool = False
    prompt_committed: bool = False
    user_message_id: str | None = None
    snapshot: StreamSnapshotMessage | None = None
    error: str | None = None
    error_code: str | None = None


class PromptQueueUpdatedMessage(StreamMeta):
    type: Literal["prompt_queue_updated"] = "prompt_queue_updated"
    queued_prompts: list[QueuedPrompt] = Field(default_factory=list)
    # The user stopped the chat: queued prompts wait for an explicit resume.
    held: bool = False


class PromptStartedMessage(StreamMeta):
    type: Literal["prompt_started"] = "prompt_started"
    queue_item: QueuedPrompt


class ReplayedStreamEvent(BaseModel):
    """One missed stream event, exactly as it was emitted to the chat room."""

    event: str
    data: dict[str, Any]


class ResumeStreamAck(BaseModel):
    """Acknowledgement payload for ``resume_stream``.

    ``replay`` is only sent to clients that opted in with ``accept_replay``:
    ``events`` holds every event after the client's ``last_seq``, in order,
    and replaces the snapshot.
    """

    status: Literal["snapshot", "no_active_stream", "interrupted", "completed", "replay"]
    snapshot: StreamSnapshotMessage | None = None
    events: list[ReplayedStreamEvent] | None = None


class ModelRequestResetMessage(StreamMeta):
    type: Literal["model_request_reset"] = "model_request_reset"
    content: str
    content_parts: list[dict[str, Any]]


ServerMessage = (
    ModelRequestResetMessage
    | StatusMessage
    | TextDeltaMessage
    | ReasoningDeltaMessage
    | ToolCallMessage
    | ToolCallArgsDeltaMessage
    | ToolResultMessage
    | ToolErrorMessage
    | ElicitationRequestMessage
    | SubAgentEventMessage
    | CommittedMessageMessage
    | PromptCommittedMessage
    | UsageMessage
    | ContextUsageMessage
    | BackgroundTasksMessage
    | DoneMessage
    | ErrorMessage
    | StreamSnapshotMessage
    | PromptQueueUpdatedMessage
    | PromptStartedMessage
)


# ---------------------------------------------------------------------------
# Client → Server messages
# ---------------------------------------------------------------------------


class PromptMessage(BaseModel):
    type: Literal["prompt"] = "prompt"
    chat_id: str = Field(description="Target chat room ID.")
    submission_id: str = Field(
        default_factory=lambda: f"sub_{uuid.uuid4().hex}",
        min_length=20,
        max_length=100,
        pattern=r"^sub_[A-Za-z0-9_-]{16,96}$",
        description="Stable idempotency key for one logical prompt submission.",
    )
    prompt: str
    runtime_event: RuntimeEventMetadata | None = None
    enqueue: bool = False
    queue_id: str | None = None
    mode: str = "append"
    parent_message_id: str | None = None
    service: str | None = None
    harness_mode: str | None = None
    llm_id: str | None = None
    extra_tool_server_ids: list[str] = Field(default_factory=list)
    image_urls: list[str] = Field(
        default_factory=list, max_length=2, description="Object storage URLs for attached images (max 2)."
    )
    scratch_draft_id: str | None = Field(
        default=None,
        min_length=14,
        max_length=102,
        pattern=r"^draft_[A-Za-z0-9_-]{8,96}$",
    )
    scratch_refs: list[ScratchRefInput] = Field(default_factory=list, max_length=20)

    def submission_payload_hash(self) -> str:
        """Return the server-authoritative digest bound to ``submission_id``.

        The client chooses the opaque idempotency key, but it cannot choose
        what that key means.  Servers hash the fully validated, default-filled
        wire payload (excluding only the key itself) and reject reuse with a
        different prompt, mode, provider selection, or attachment set.
        """

        payload = self.model_dump(
            mode="json",
            exclude={"submission_id", "enqueue", "queue_id"},
        )
        if payload.get("runtime_event") is None:
            payload.pop("runtime_event", None)  # Preserve existing user submission digests.
        elif payload["runtime_event"].get("goal") is None:
            # And existing runtime-event digests: a wakeup queued before
            # `goal` existed must still match itself when it is replayed.
            payload["runtime_event"].pop("goal", None)
        encoded = json.dumps(
            payload,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()


class ElicitationResponseMessage(BaseModel):
    type: Literal["elicitation_response"] = "elicitation_response"
    elicitation_id: str
    action: Literal["accept", "decline", "cancel"] = "accept"
    content: dict[str, str | int | float | bool | list[str] | None] | None = None

    def to_response(self) -> ElicitationResponse:
        return ElicitationResponse(
            elicitation_id=self.elicitation_id,
            action=self.action,
            content=self.content,
        )


class ApprovalDecision(BaseModel):
    """Per-tool-call decision for safecmd-style command approvals."""

    approved: bool
    """True to approve the tool call (run it) / False to deny."""
    message: str | None = None
    """Optional reason shown back to the agent when ``approved`` is False."""
    persist: bool = False
    """When True the server writes a matching rule to ``.cairnly/permissions.json``
    so subsequent calls with the same target auto-resolve to the same action.
    Backs the desktop UI's "Always" button.
    """
    pattern: str | None = None
    """Optional fnmatch pattern to persist instead of the exact canonical
    target — e.g. ``src/*`` to allow every edit under ``src/``. Picked from
    the ``persist_options`` the server attached to the approval request. Only
    honored when ``persist`` is True and the pattern actually matches the
    call's canonical target; otherwise the exact target is used (fail-safe).
    """


class QuestionDecision(BaseModel):
    """User response to an ``ask_question`` deferred-tool call.

    Sent under ``ApprovalResponseMessage.answers`` (a separate field from
    ``decisions`` so the schema for command approvals stays clean). Keyed
    by ``tool_call_id`` like decisions.
    """

    cancelled: bool = False
    """True when the user dismissed the question without answering. The
    runtime maps this to ``ToolDenied`` so the agent receives ``message``.
    """
    answers: list[str] = Field(default_factory=list)
    """One answer per question in the original ``questions`` array, in order.
    Ignored when ``cancelled`` is True.
    """
    message: str | None = None
    """Cancellation reason returned to the agent. Only used when
    ``cancelled`` is True; defaults to ``"User cancelled."`` server-side.
    """


class ApprovalResponseMessage(BaseModel):
    """Client → server decisions for a pending approval request.

    Emitted in response to a server-side ``approval_request`` stream event.
    ``decisions`` carries safecmd-style approve/deny per tool_call_id;
    ``answers`` carries ``ask_question`` answers per tool_call_id. Any
    tool call listed in the original request that is missing from BOTH
    maps is treated as denied.
    """

    type: Literal["approval_response"] = "approval_response"
    request_id: str
    decisions: dict[str, ApprovalDecision] = Field(default_factory=dict)
    answers: dict[str, QuestionDecision] = Field(default_factory=dict)


class CancelMessage(BaseModel):
    type: Literal["cancel"] = "cancel"


class ResumeStreamMessage(BaseModel):
    """Client request to resume an in-flight stream after reconnection."""

    type: Literal["resume_stream"] = "resume_stream"
    chat_id: str
    stream_id: str
    last_seq: int | None = None
    # Opt-in for a ``replay`` ack. Older clients send ``last_seq`` without
    # understanding ``replay``, so they keep getting snapshots.
    accept_replay: bool = False


ClientMessage = (
    PromptMessage
    | ElicitationResponseMessage
    | ApprovalResponseMessage
    | CancelMessage
    | ResumeStreamMessage
)


# ---------------------------------------------------------------------------
# Parsing helpers
# ---------------------------------------------------------------------------


def parse_client_message(data: dict[str, Any]) -> ClientMessage:
    """Parse a raw JSON dict into the appropriate ``ClientMessage`` variant."""
    msg_type = data.get("type")
    if msg_type == "prompt":
        message = PromptMessage.model_validate(data)
        if message.runtime_event is not None:
            raise ValueError("Runtime event metadata is server-owned.")
        return message
    if msg_type == "elicitation_response":
        return ElicitationResponseMessage.model_validate(data)
    if msg_type == "approval_response":
        return ApprovalResponseMessage.model_validate(data)
    if msg_type == "cancel":
        return CancelMessage.model_validate(data)
    if msg_type == "resume_stream":
        return ResumeStreamMessage.model_validate(data)
    raise ValueError(f"Unknown client message type: {msg_type!r}")
