"""Pydantic contracts for storage and turn-persistence boundaries."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from local_runtime.customization.context_compaction import DEFAULT_COMPACT_THRESHOLD

JsonDict = dict[str, Any]


class RuntimeInternalModel(BaseModel):
    """Base for internal runtime handoff models."""

    model_config = ConfigDict(
        arbitrary_types_allowed=True,
        extra="forbid",
    )


class BuiltChatRuntime(RuntimeInternalModel):
    workspace_id: str
    workspace: Any
    user_id: str
    user_email: str | None = None
    client_context: Any
    composer_prefs: Any
    llm_id: str
    # Human-facing catalog label retained alongside the provider execution id.
    llm_display_name: str | None = None
    # Platform-managed (marketplace/gateway) vs the user's own provider. Drives
    # whether failure copy may tell the user to fix a credential or URL.
    llm_is_user_configured: bool = False
    custom_recovery_fingerprint: str | None = None
    harness_mode: str
    agent: Any
    model: Any
    backend: Any
    permissions: Any
    context_window: int | None = None
    # Fraction of ``context_window`` at which history is compacted.
    compact_threshold: float = DEFAULT_COMPACT_THRESHOLD
    capabilities: list[Any]
    # Derives the per-run reasoning capability from the thinking level
    # (``ReasoningProfile``); applied per run, not baked into ``agent``.
    reasoning_profile: Any = None
    # What the build read that can change under the agent (``BuildInputs``);
    # re-read and compared at the start of every turn.
    inputs: Any = None
    # The pooled MCP servers the toolsets were assembled from (unguarded), so
    # the agent can tell whether an MCP fact actually changed its tools.
    mcp_toolsets: list[Any] = Field(default_factory=list)
    # Runtime-default MCP servers enabled for the chat that the build could not
    # acquire; the agent retries them later (ChatAgent._check_inputs).
    missing_default_mcp: list[str] = Field(default_factory=list)
    memory_repository: Any
    plan_store: Any
    instructions: str


class PreparedTurn(RuntimeInternalModel):
    workspace_id: str
    chat_id: str
    mode: str
    user_message_id: str
    started_at: str
    effective_prompt: str
    message_history: list[Any]
    pre_turn_count: int
    user_content_parts: list[JsonDict] = Field(default_factory=list)
    runtime_event: JsonDict | None = None


class TurnPersistenceInput(RuntimeInternalModel):
    workspace_id: str
    chat_id: str
    mode: str
    llm_id: str
    harness_mode: str | None = None
    user_id: str
    user_message_id: str
    started_at: str | None = None
    effective_prompt: str
    user_content_parts: list[JsonDict] = Field(default_factory=list)
    runtime_event: JsonDict | None = None
    model_messages: list[Any] = Field(default_factory=list)
    final_content: str = ""
    content_parts: list[JsonDict] = Field(default_factory=list)
    usage: JsonDict | None = None
    persisted_usage: JsonDict | None = None
    service_name: str | None = None
    model_name: str | None = None
    finish_reason: str = "stop"
    message_metadata: JsonDict = Field(default_factory=dict)
    error_msg: str | None = None
    # Background-shell registry the turn ended on; a later turn on another one
    # tells the model that earlier shells are gone.
    shell_session: str | None = None
    # The registry the turn's prompt went out with: notes before that prompt
    # were decided against it, so later reads place them the same way.
    shell_session_started: str | None = None
    # How tool calls the turn left without a result ended, by tool_call_id
    # (``turn_notes.UnfinishedCall``); unlisted calls get the generic result.
    unfinished_tool_calls: dict[str, Any] = Field(default_factory=dict)
    # A resumed turn: the record it continues (its committed event has no user
    # message), and the time it has spent paused, left out of its work time.
    continues: str | None = None
    paused_ms: int | None = None


class PersistedTurn(RuntimeInternalModel):
    model_message_ids: list[str]
    committed_message_id: str | None = None
    ui_meta: JsonDict
    final_content: str
    content_parts: list[JsonDict]
    committed_event: JsonDict | None = None


class PendingApproval(BaseModel):
    """Durable record of a turn suspended at ``WAITING_FOR_APPROVAL``.

    Persisted as a per-chat sidecar (``pending_interaction.json``) when the
    agent enters approval so the turn can be *resumed* after a runtime restart —
    the in-memory approval future does not survive the process. ``deferred_messages``
    holds the serialized pydantic-ai tail (ending in the ``ModelResponse`` whose
    tool calls are still unprocessed), which is exactly what
    ``run_stream_events(message_history=..., deferred_tool_results=...)`` needs to
    continue the run. Kept *out* of the committed segment so it is never sealed
    (sealing would satisfy the tool calls and defeat resume).
    """

    # JSON-safe by construction (model_dump_json), unlike the internal models.
    model_config = ConfigDict(extra="forbid")

    # Which "awaiting the client" kind this is. Defaults to "approval" so
    # sidecars written before this field validate unchanged. (Durable
    # restart-resume stays approval-only; the field lets get_chat surface the
    # unified `pending_deferred` view.)
    kind: str = "approval"
    request_id: str
    wire_tool_calls: list[JsonDict] = Field(default_factory=list)
    deferred_messages: list[JsonDict] = Field(default_factory=list)
    user_message_id: str | None = None
    user_content_parts: list[JsonDict] = Field(default_factory=list)
    created_at: str | None = None
    manager_observation_only: StrictBool | None = None
