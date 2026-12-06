"""What a turn is asked to do, and the state its collaborators share."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from pydantic_ai import DeferredToolRequests
from pydantic_ai.tools import DeferredToolResults
from cairnly_sdk.client.event_translator import StreamEventTranslator
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage
from cairnly_sdk.elicitation import ElicitationRequest, ElicitationResponse

from local_runtime.chat.request_recovery import ModelRequestRecovery
from local_runtime.chat.turn_progress import TurnProgress
from local_runtime.harness.deps import HarnessDeps
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint
from local_runtime.scratchpad.schema import ScratchpadRunScope, ScratchRefInput


@dataclass(frozen=True, kw_only=True)
class TurnRequest:
    """One call of ``ChatAgent.run_turn``: a new prompt, or a resume."""

    prompt: str | None
    submission_id: str | None = None
    submission_payload_hash: str | None = None
    runtime_event: dict[str, Any] | None = None
    mode: str = "append"
    parent_message_id: str | None = None
    images: list[dict[str, Any]] | None = None
    queue_id: str | None = None
    scratch_draft_id: str | None = None
    scratch_refs: list[ScratchRefInput] | None = None
    scheduled_task: dict[str, Any] | None = None
    resume_model_request: RecoveryCheckpoint | None = None
    resume_response: ApprovalResponseMessage | None = None
    resume_elicitation: tuple[ElicitationRequest, ElicitationResponse, str] | None = None

    @property
    def is_resume(self) -> bool:
        return (
            self.resume_model_request is not None
            or self.resume_response is not None
            or self.resume_elicitation is not None
        )


@dataclass(kw_only=True)
class TurnSeed:
    """Where a turn starts: its user message and the history it runs on."""

    user_msg_id: str
    turn_started_at: str | None
    effective_prompt: str
    pre_turn_count: int
    user_content_parts: list[dict[str, Any]]
    run_message_history: list[Any]
    # The prompt the run sends; ``None`` when the history already holds it.
    run_user_message: Any
    mode: str
    runtime_event: dict[str, Any] | None
    deferred_results: DeferredToolResults | None = None


@dataclass(kw_only=True)
class TurnState:
    """Mutable state of one turn, shared by its collaborators.

    Several values change while the turn runs and every reader must see the
    latest one: a compaction replaces the history and its scratchpad scope, a
    retry replaces the translator, an approval-resume rebuild replaces
    ``deps``.
    """

    workspace_id: str
    mode: str
    runtime_event: dict[str, Any] | None
    user_msg_id: str
    turn_started_at: str | None
    effective_prompt: str
    pre_turn_count: int
    user_content_parts: list[dict[str, Any]]
    run_message_history: list[Any]
    run_user_message: Any
    deferred_results: DeferredToolResults | None
    active_scratchpad_scope: ScratchpadRunScope | None
    deps: HarnessDeps
    translator: StreamEventTranslator
    # The turn this one continues (``mode="continue"`` or a resume of one).
    continued: Any | None
    paused_ms: int | None
    # The background session this turn's prompt went out with.
    prompt_shell_session: str | None
    # Stable request id for this assistant turn (32-char hex UUID). Sent to
    # the gateway as the request id for log/error correlation and stored on
    # the persisted turn metadata as ``request_id``. It is an opaque id only:
    # no turn content is exported for tracing (zero data retention).
    assistant_trace_id: str

    # Per model run; reset each time the run is (re)started.
    request_recovery: ModelRequestRecovery | None = None
    turn_progress: TurnProgress | None = None
    deferred_requests: DeferredToolRequests | None = None
    run_result_messages: list[Any] | None = None
    llm_http_retry_exhausted: bool = False

    # Scratchpad references steered into this turn, until it is saved.
    steered_refs: dict[str, ScratchRefInput] = field(default_factory=dict)
    applied_steering: dict[str, Any] = field(default_factory=dict)
    # A resumed run's own messages, moved out of the request by a compaction
    # rotation but still part of the turn that is saved.
    compacted_turn_messages: list[Any] = field(default_factory=list)
    # Whether the next prompt should start from a compacted history: set by
    # the provider's usage or the post-turn recount, cleared by a rotation.
    post_turn_compaction_pending: bool = False
    active_prompt_tagged: bool = False
    steering_reconciled: bool = False

    @classmethod
    def from_seed(cls, seed: TurnSeed, **fields: Any) -> TurnState:
        return cls(
            mode=seed.mode,
            runtime_event=seed.runtime_event,
            user_msg_id=seed.user_msg_id,
            turn_started_at=seed.turn_started_at,
            effective_prompt=seed.effective_prompt,
            pre_turn_count=seed.pre_turn_count,
            user_content_parts=seed.user_content_parts,
            run_message_history=seed.run_message_history,
            run_user_message=seed.run_user_message,
            deferred_results=seed.deferred_results,
            **fields,
        )
