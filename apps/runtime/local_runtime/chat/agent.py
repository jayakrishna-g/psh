"""ChatAgent — long-running per-chat agent backed by ChatLifecycle.

One ``ChatAgent`` exists per active chat. It owns the heavy resources for
that chat (the ``pydantic_ai.Agent``, capabilities, sandbox backend,
permission evaluator) and runs prompts through them. The agent lives until
the chat is archived, the registry LRU-evicts it, or a long-idle sweep
marks it stale.

The build (loading composer prefs, looking up the workspace row, connecting
to the registry, instantiating the `pydantic_ai.Agent`) is **lazy** — it
runs on first ``run_turn``, not on chat creation. Most created chats never
see a message, so eager build would warm an MCP pool for nothing.
"""

from __future__ import annotations

import asyncio
import dataclasses
import time
import uuid
from collections.abc import AsyncGenerator, Sequence
from contextlib import aclosing
from typing import Any

import structlog
from pydantic_ai import Agent
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai_summarization import ContextManagerCapability
from cairnly_sdk.client.event_translator import StreamEventTranslator
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage
from cairnly_sdk.elicitation import ElicitationRequest, ElicitationResponse
from cairnly_sdk.mcp.elicitation import (
    reset_preapproved_elicitation,
    set_preapproved_elicitation,
)

from local_runtime.chat.rate_limit_wait import ModelRateLimitWait
from local_runtime.chat.runtime_builder import BuildInputs, ChatRuntimeBuilder
from local_runtime.chat.services import ChatServices
from local_runtime.chat.turn.compaction import compact_history, summarize_history
from local_runtime.chat.turn.runner import TurnRunner
from local_runtime.chat.turn.state import TurnRequest
from local_runtime.chatlifecycle.controller import ChatLifecycleController
from local_runtime.chatlifecycle.machine import ChatLifecycle
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.schema import ChatLifecycleSnapshot
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.composer import agent_build_key, normalize_composer_preferences
from local_runtime.customization.context_compaction import DEFAULT_COMPACT_THRESHOLD
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.harness.capabilities.subagent import foreground as subagent_foreground
from local_runtime.harness.capabilities.subagent.ownership import (
    own_turn_subagents,
    share_task_registry,
)
from local_runtime.harness.context_capability import RuntimeContextManagerCapability
from local_runtime.harness.context_tokens import ContextTokenLedger
from local_runtime.harness.task_listener import subagent_task_snapshots
from local_runtime.memory import ScopedMemoryRepository
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.persistence.chat.chat_turns import ChatTurnPersistenceService
from local_runtime.persistence.chat.history_codec import TurnContext
from local_runtime.persistence.chat.request_recovery import (
    RecoveryCheckpoint,
)
from local_runtime.schemas.common import ClientContext, ComposerPreferences
from local_runtime.schemas.storage import BuiltChatRuntime
from local_runtime.scratchpad.schema import (
    LocalPathTarget,
    ScratchpadRunScope,
    ScratchRefInput,
)

logger = structlog.get_logger(__name__)

ChatAgentState = ChatLifecycleState


# A runtime-default MCP server (MR Hub) that is enabled for a chat but failed to
# connect at build time is retried at the start of a later turn: after this long,
# doubling per consecutive failed attempt up to the cap. Each retry is one
# rebuild, so a server that stays down must not cost one every turn.
_DEFAULT_MCP_RETRY_BASE_SECONDS = 60.0
_DEFAULT_MCP_RETRY_CAP_SECONDS = 600.0


class ChatAgent:
    """Per-chat long-running agent with an explicit state machine."""

    def __init__(
        self,
        *,
        chat_id: str,
        services: ChatServices,
    ) -> None:
        self.chat_id, self.harness_id = chat_id, "cairnly"
        self._recovery_store = services.recovery_store
        self._recovery_owner = services.recovery_owner or uuid.uuid4().hex
        self._recovery_wait = services.recovery_wait
        self._chat_store = services.chat_store
        self._chat_service = services.chat_service
        self._workspace_store = services.workspace_store
        self._workspace_registry = services.workspace_registry
        self._message_store = services.message_store
        self._meta_store = services.chat_meta_store
        self._auth = services.auth
        self._settings = services.settings
        self._gateway_url = services.gateway_url
        self._session_factory = services.session_factory
        self._non_interactive = services.non_interactive
        self._scratchpad = services.scratchpad
        self._task_listener = services.task_listener
        self._steering_queue = services.steering_queue
        # Pushes a background task's start/exit to the task poll immediately.
        self._task_change = services.task_change
        self._goal_focus = services.compaction_focus
        self._goal_running = services.goal_running
        self._retained_task_managers: tuple[Any, ...] = ()
        self._runtime_builder = ChatRuntimeBuilder(chat_id=chat_id, services=services)

        self._state: ChatAgentState = ChatAgentState.UNBUILT
        publisher = services.lifecycle_publisher
        snapshot_reader = services.lifecycle_snapshot_reader
        if publisher is None or snapshot_reader is None:
            # Bare construction (tests): a private event app so lifecycle facts
            # have somewhere to go. Production wires the shared app via
            # SessionManager.
            events = RuntimeEventApp()
            publisher = publisher or ChatLifecyclePublisher(events)
            snapshot_reader = snapshot_reader or ChatLifecycleSnapshotReader(events)
        self._lifecycle = ChatLifecycle(
            self,
            chat_id=chat_id,
            publisher=publisher,
            snapshot_reader=snapshot_reader,
        )
        self._lifecycle_controller = ChatLifecycleController(self._lifecycle)
        self._turn_persistence = ChatTurnPersistenceService(
            message_store=services.message_store,
            chat_meta_store=services.chat_meta_store,
            lifecycle_controller=self._lifecycle_controller,
            state_getter=lambda: self.state,
        )
        self._build_lock = asyncio.Lock()
        self._turn_lock = asyncio.Lock()
        self._current_task: asyncio.Task[Any] | None = None
        self._stop_requested = False
        # How a requested stop is saved: ``user_stopped``, or ``interrupted``
        # when the app stopped the turn (``request_stop(by_user=False)``).
        self._stop_reason = "user_stopped"
        self._invalidated = False
        self._rebuild_pending = False
        self._last_active = time.monotonic()

        # Resources populated by _build()
        self.workspace_id: str | None = None
        self.workspace: Any | None = None  # Workspace
        self._user_id: str | None = None
        self._user_email: str | None = None
        self._client_context: ClientContext | None = None
        self._composer_prefs: ComposerPreferences | None = None
        self._llm_id: str | None = None
        self._llm_display_name: str | None = None
        self._llm_is_user_configured: bool = False
        self._custom_recovery_fingerprint: str | None = None
        self._harness_mode: str | None = None
        self._agent: Agent | None = None
        self._model: Any | None = None
        self._context_window: int | None = None
        # Fraction of the window at which history is compacted (Settings).
        self._compact_threshold: float = DEFAULT_COMPACT_THRESHOLD
        # What this chat's requests really cost (instructions, tools, the
        # provider's own counts). Shared with the context capability and kept
        # across rebuilds; a different model starts a new one.
        self._context_ledger = ContextTokenLedger()
        self._capabilities: list[AbstractCapability[Any]] | None = None
        # What the build read (``BuildInputs``) and the pooled MCP server
        # objects it assembled toolsets from (unguarded, in build order): the
        # turn-start check compares both against the live state.
        self._built_inputs: BuildInputs | None = None
        self._mcp_toolsets: tuple[Any, ...] | None = None
        # Runtime-default MCP servers enabled for this chat that the build could
        # not acquire, and when a later turn may retry them (see _check_inputs).
        self._missing_default_mcp: tuple[str, ...] = ()
        self._default_mcp_failures = 0
        self._default_mcp_retry_at = 0.0
        # Thinking effort is applied per run (see ``ReasoningProfile``), so a
        # level change swaps this capability instead of rebuilding the Agent.
        self._reasoning_profile: Any | None = None
        self._reasoning_capability: AbstractCapability[Any] | None = None
        self._memory_repository: ScopedMemoryRepository | None = None
        self._plan_store: PlanStore | None = None
        self._instructions: str | None = None

    # ------------------------------------------------------------------
    # State machine helpers
    # ------------------------------------------------------------------

    @property
    def state(self) -> ChatAgentState:
        return self._lifecycle.state

    @property
    def lifecycle_snapshot(self) -> ChatLifecycleSnapshot:
        return self._lifecycle.snapshot()

    @property
    def last_active(self) -> float:
        return self._last_active

    @property
    def current_turn_task(self) -> asyncio.Task[Any] | None:
        """The task running the in-flight turn, if any — used by graceful
        shutdown to await stopped-turn persistence after ``request_stop``."""
        return self._current_task

    @property
    def is_running(self) -> bool:
        return self._state in (
            ChatAgentState.STREAMING,
            ChatAgentState.WAITING_FOR_APPROVAL,
            ChatAgentState.STOPPED,
            ChatAgentState.PERSISTING,
        )

    def _touch(self) -> None:
        self._last_active = time.monotonic()

    def _rate_limit_wait(self) -> ModelRateLimitWait | None:
        """Cairnly's own models wait out a rate limit and carry on.

        A provider the user configured keeps its own retry policy.
        """
        if self._llm_is_user_configured:
            return None
        return ModelRateLimitWait(model=self._llm_id)

    # ------------------------------------------------------------------
    # Public lifecycle
    # ------------------------------------------------------------------

    def invalidate(self) -> None:
        """Mark the cached pydantic-ai Agent stale; rebuilt on next turn."""
        if self._turn_lock.locked():
            self._rebuild_pending = True
            logger.debug("ChatAgent rebuild deferred until turn completes", chat_id=self.chat_id)
            return
        self._invalidated = True
        logger.debug("ChatAgent invalidated", chat_id=self.chat_id)

    def invalidate_for_preferences(self, preferences: Any) -> bool:
        """Rebuild for new composer preferences, unless the agent is already
        built with everything those preferences bake in.

        Clients re-save composer preferences far more often than they change
        them. A change confined to fields applied per run (the thinking level)
        or never read by the build is adopted in place. Mid-turn the running
        turn keeps its preferences, so any change defers to a rebuild after
        it. Nothing built yet (never built, suspended, failed) means the next
        turn builds from the stored preferences anyway. This is an early hint:
        the turn-start check (:meth:`_check_inputs`) reaches the same verdict
        from the stored preferences even when nobody calls it. Returns whether
        it invalidated.
        """
        built = self._composer_prefs
        if built is None or self._agent is None:
            return False
        new = normalize_composer_preferences(preferences)
        if new == built:
            return False
        if agent_build_key(built) != agent_build_key(new) or self._turn_lock.locked():
            self.invalidate()
            return True
        self._adopt_preferences(new)
        return False

    def _adopt_preferences(self, preferences: ComposerPreferences) -> None:
        """Take preferences that differ only outside the build key.

        Updates what recovery checkpoints snapshot (``_composer_prefs``) and
        the per-run reasoning capability, so both track the stored chat."""
        self._composer_prefs = preferences
        self._reasoning_capability = self._reasoning_for(preferences)
        if self._built_inputs is not None:
            self._built_inputs = dataclasses.replace(self._built_inputs, preferences=preferences)
        logger.debug("ChatAgent adopted preferences without a rebuild", chat_id=self.chat_id)

    def _share_context_ledger(self) -> None:
        """Have the context capability measure into this chat's ledger, so
        its overhead and calibration also drive the checks before and after a
        turn, and survive a rebuild."""
        for capability in self._capabilities or []:
            if isinstance(capability, RuntimeContextManagerCapability):
                capability.ledger = self._context_ledger

    def _context_snapshot(self) -> dict[str, Any] | None:
        """The ledger as kept with the chat's segment (the context breakdown)."""
        return self._context_ledger.snapshot(self._context_window, self._compact_threshold)

    async def _restore_context_ledger(self) -> None:
        """After a restart, take up this chat's last measurements (overhead,
        calibration) until a request of this run measures them again."""
        if self._context_ledger.overhead is not None:
            return
        try:
            info = await self._message_store.latest_segment_context_info(chat_id=self.chat_id)
        except Exception:
            logger.debug("Context measurements unavailable", chat_id=self.chat_id, exc_info=True)
            return
        if info and info.get("llm_id") == self._llm_id:
            self._context_ledger.restore(info.get("breakdown"))

    def _reasoning_for(self, prefs: ComposerPreferences | None) -> AbstractCapability | None:
        profile = self._reasoning_profile
        if profile is None or prefs is None:
            return None
        return profile.capability(prefs.thinking_level)

    def uses_llm(self, llm_id: str) -> bool:
        """Whether the built agent holds a client for ``llm_id``."""
        return self._agent is not None and self._llm_id == llm_id

    def _toolsets_changed(self) -> bool:
        """Whether the workspace would now hand this chat different MCP
        servers than the ones its agent was built with (identity, in order).

        The pools re-enter the SAME server object on a reconnect, so a
        dropped-and-revived server leaves this unchanged; a removed, added or
        reconfigured one (a fresh object) changes it."""
        built = self._mcp_toolsets
        workspace = self.workspace
        if built is None or workspace is None:
            return True
        prefs = self._composer_prefs
        disabled = set(prefs.disabled_mcp_server_ids) if prefs is not None else set()
        live = workspace.mcp_toolsets(disabled_aliases=disabled)
        return len(live) != len(built) or any(a is not b for a, b in zip(live, built, strict=True))

    def _mark_stale(self, reason: str, **details: Any) -> None:
        """Flag the agent for a rebuild. Every caller holds the turn lock, so
        nothing is streaming and the rebuild can be taken now rather than
        deferred the way :meth:`invalidate` defers it."""
        logger.info(f"Rebuilding agent: {reason}", chat_id=self.chat_id, **details)
        self._invalidated = True

    async def _check_inputs(self) -> None:
        """Before a turn (or an approval resume) runs on the built agent,
        compare what it was built from with the live state.

        Marks the agent stale when anything baked in differs — MCP servers,
        preferences in the build key, the signed-in user, client context, the
        prompt's plan / AGENTS.md / handoff / SDK sections, user hooks, the
        default-MCP transports, the model registry's view of the model — and
        adopts preference changes that need no rebuild. This makes staleness
        a property checked where it matters instead of one every writer must
        remember to signal; explicit invalidations only make it earlier. Any
        failure to read the inputs rebuilds (the build re-reads them anyway).

        A runtime-default MCP server that was enabled but not acquired at build
        time is retried after a growing delay: its fingerprint is the same
        whether or not the connection worked, so without this a transient
        failure would hide its tools for as long as the agent lives.
        """
        built = self._built_inputs
        if self._invalidated or built is None or self._agent is None or self.workspace is None:
            return
        try:
            if self._toolsets_changed():
                self._mark_stale("MCP servers changed")
                return
            current = await self._runtime_builder.read_inputs(workspace=self.workspace)
        except Exception:
            logger.warning(
                "Could not check the agent's inputs; rebuilding", chat_id=self.chat_id, exc_info=True
            )
            self._mark_stale("inputs unreadable")
            return
        changed = current.rebuild_differences(built)
        if changed:
            self._mark_stale("inputs changed", changed=changed)
            return
        if current.preferences != built.preferences:
            self._adopt_preferences(current.preferences)
        still_missing = set(self._missing_default_mcp) & {sid for sid, _ in current.default_mcp}
        if still_missing and time.monotonic() >= self._default_mcp_retry_at:
            self._mark_stale(
                "retrying default MCP servers that failed to connect",
                servers=sorted(still_missing),
                attempt=self._default_mcp_failures,
            )

    def _track_default_mcp(self, missing: Sequence[str]) -> None:
        """Remember which enabled default-MCP servers the build could not
        acquire, and schedule the next retry (doubling, capped)."""
        self._missing_default_mcp = tuple(missing)
        if not missing:
            self._default_mcp_failures = 0
            self._default_mcp_retry_at = 0.0
            return
        self._default_mcp_failures += 1
        # 60 * 2**4 already exceeds the ten-minute cap. Bound the exponent
        # before converting to float, even after thousands of failures.
        delay = min(
            _DEFAULT_MCP_RETRY_BASE_SECONDS * 2 ** min(self._default_mcp_failures - 1, 4),
            _DEFAULT_MCP_RETRY_CAP_SECONDS,
        )
        self._default_mcp_retry_at = time.monotonic() + delay

    async def cancel(self) -> None:
        """Cancel the in-flight turn, if any."""
        task = self._current_task
        if task is not None and not task.done():
            task.cancel()

    async def request_stop(self, *, by_user: bool = True) -> bool:
        """Stop the in-flight turn and persist partial assistant output.

        ``by_user`` is false when the app stops the turn itself (shutdown, a
        lost sign-in): the turn is saved as ``interrupted``, so neither the
        chat nor the model is told that the user stopped it.

        The state check, the stop flag, and the task cancel happen atomically
        under the lifecycle lock (``guard``) so a turn completing concurrently
        cannot slip between the check and the cancel. The actual
        ``STOP_REQUESTED`` transition is emitted later by the persistence path
        once the cancelled stream unwinds."""
        task = self._current_task
        if task is None or task.done():
            return False

        def _do_stop() -> None:
            self._stop_requested = True
            self._stop_reason = "user_stopped" if by_user else "interrupted"
            task.cancel()

        return await self._lifecycle.guard(
            (ChatAgentState.STREAMING, ChatAgentState.WAITING_FOR_APPROVAL),
            _do_stop,
        )

    async def suspend(self) -> None:
        """Drop heavy in-process state. The workspace pool stays open
        because it's shared with other chats."""
        if self._state not in (ChatAgentState.IDLE, ChatAgentState.ERROR):
            return
        listener = getattr(self, "_task_listener", None)
        if listener is not None and listener.has_listeners(self.chat_id):
            return
        if any(manager.tasks for manager in self.task_managers()):
            return
        await self._lifecycle_controller.suspend_requested()
        self._release_agent_state()

    async def mark_stale(self) -> None:
        """Move SUSPENDED → STALE so the registry knows the entry is
        ready for cleanup."""
        if self._state != ChatAgentState.SUSPENDED:
            return
        await self._lifecycle_controller.stale_timeout_elapsed()

    async def close(self) -> None:
        """Terminal teardown."""
        if self._state == ChatAgentState.CLOSED:
            return
        await self.cancel()
        listener = getattr(self, "_task_listener", None)
        if listener is not None:
            listener.forget_chat(self.chat_id, backend=getattr(self, "_backend", None))
        await self._stop_subagent_tasks()
        # Reap background processes before dropping the backend — every eviction
        # path (LRU-stale sweep, saga, explicit close, shutdown) routes here.
        self._reap_background(getattr(self, "_backend", None))
        if self.workspace is not None:
            try:
                self.workspace.detach_chat_agent(self.chat_id)
            except Exception:
                pass
        # The chat owns its desktop MCP connection; a chat that is going away
        # (LRU eviction, idle sweep, archive, shutdown) must release it.
        try:
            await self._runtime_builder.close()
        except Exception:
            logger.warning(
                "Releasing chat runtime resources failed",
                chat_id=self.chat_id,
                exc_info=True,
            )
        self._release_agent_state()
        await self._lifecycle_controller.close_requested()

    # ------------------------------------------------------------------
    # Run a turn
    # ------------------------------------------------------------------

    async def resume_turn(
        self, response: ApprovalResponseMessage
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Resume a turn that was suspended at ``WAITING_FOR_APPROVAL`` before a
        restart, applying the client's decisions from ``response``.

        No-op (yields nothing) if there is no matching pending-approval sidecar —
        e.g. the future was still live, or another turn already consumed it."""
        async for event in self.run_turn(prompt=None, resume_response=response):
            yield event

    async def resume_elicitation_turn(
        self,
        request: ElicitationRequest,
        response: ElicitationResponse,
        *,
        user_message_id: str,
        mode: str = "append",
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Replay a durable user turn and auto-answer its elicitation.

        A process restart cannot preserve the suspended MCP coroutine. The
        canonical user message is already in JSONL, so the safe recovery path
        is to replay that turn without appending another user message and bind
        the response to the matching elicitation request.
        """
        async for event in self.run_turn(
            prompt=None,
            mode=mode,
            resume_elicitation=(request, response, user_message_id),
        ):
            yield event

    async def run_turn(
        self,
        *,
        prompt: str | None,
        submission_id: str | None = None,
        submission_payload_hash: str | None = None,
        runtime_event: dict[str, Any] | None = None,
        mode: str = "append",
        parent_message_id: str | None = None,
        images: list[dict[str, Any]] | None = None,
        queue_id: str | None = None,
        scratch_draft_id: str | None = None,
        scratch_refs: list[ScratchRefInput] | None = None,
        scheduled_task: dict[str, Any] | None = None,
        resume_model_request: RecoveryCheckpoint | None = None,
        resume_response: ApprovalResponseMessage | None = None,
        resume_elicitation: tuple[
            ElicitationRequest, ElicitationResponse, str
        ]
        | None = None,
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Execute one prompt turn against the chat-bound agent."""
        if self._state == ChatAgentState.CLOSED:
            raise RuntimeError("ChatAgent is closed; create a new chat to continue.")
        if mode not in {"append", "edit", "regenerate", "continue", "compact"}:
            raise ValueError(f"Unknown prompt mode {mode!r}.")

        if mode == "compact" and (self.is_running or self._turn_lock.locked()):
            raise ValueError("Chat is busy; wait for the current turn before compacting.")

        if resume_response is not None and resume_elicitation is not None:
            raise ValueError("Only one suspended interaction can be resumed at a time.")

        async with self._turn_lock:
            # Check inputs only after the previous turn releases the chat.
            # Otherwise a waiting prompt could invalidate a streaming agent
            # and attempt PREPARE_REQUESTED from STREAMING. Recheck lifecycle
            # state here too: the previous turn may have failed while we waited.
            if self._state == ChatAgentState.CLOSED:
                raise RuntimeError("ChatAgent is closed; create a new chat to continue.")
            if self._state == ChatAgentState.ERROR:
                await self._lifecycle_controller.error_recovered()

            if resume_response is not None or resume_elicitation is not None:
                # Heal before building so a dead-at-build server is not
                # permanently omitted from a restarted approval's toolset.
                await self._heal_workspace_pool()
            await self._ensure_built()

            self._touch()
            self._stop_requested = False
            self._stop_reason = "user_stopped"
            await self._lifecycle_controller.turn_started()
            task = asyncio.current_task()
            self._current_task = task
            preapproval_token = None
            if resume_elicitation is not None:
                preapproval_token = set_preapproved_elicitation(
                    resume_elicitation[0], resume_elicitation[1]
                )
            try:
                if mode == "compact":
                    async for event in self._compact_history():
                        yield event
                    return
                # Async subagents may outlive an approval pause, not the turn.
                async with (
                    own_turn_subagents(),
                    aclosing(
                        self._stream_turn(
                            prompt=prompt,
                            runtime_event=runtime_event,
                            submission_id=submission_id,
                            submission_payload_hash=submission_payload_hash,
                            mode=mode,
                            parent_message_id=parent_message_id,
                            images=images,
                            queue_id=queue_id,
                            scratch_draft_id=scratch_draft_id,
                            scratch_refs=scratch_refs,
                            scheduled_task=scheduled_task,
                            resume_model_request=resume_model_request,
                            resume_response=resume_response,
                            resume_elicitation=resume_elicitation,
                        )
                    ) as turn,
                ):
                    async for event in turn:
                        self._touch()
                        yield event
            except Exception:
                if self._state in (
                    ChatAgentState.STREAMING,
                    ChatAgentState.WAITING_FOR_APPROVAL,
                ):
                    await self._lifecycle_controller.fail_active_turn_persistence()
                elif self._state == ChatAgentState.STOPPED:
                    await self._lifecycle_controller.fail_stopped_turn_persistence()
                elif self._state == ChatAgentState.PERSISTING:
                    await self._lifecycle_controller.persist_failed()
                raise
            finally:
                if preapproval_token is not None:
                    reset_preapproved_elicitation(preapproval_token)
                self._current_task = None
                if self._rebuild_pending:
                    self._invalidated = True
                    self._rebuild_pending = False
                self._stop_requested = False
                self._touch()
                # Safety net: if the turn unwound without the persistence path
                # already returning us to IDLE, drive the matching intent events
                # to reach IDLE.
                controller = self._lifecycle_controller
                if self._state in (
                    ChatAgentState.STREAMING,
                    ChatAgentState.WAITING_FOR_APPROVAL,
                ):
                    await controller.turn_completed()
                    await controller.persist_succeeded()
                elif self._state == ChatAgentState.STOPPED:
                    await controller.stop_ready_to_persist()
                    await controller.persist_succeeded()
                elif self._state == ChatAgentState.PERSISTING:
                    await controller.persist_succeeded()

    async def _summarize_history(
        self,
        cap: ContextManagerCapability,
        messages: list[Any],
        focus: str | None = None,
    ) -> tuple[list[Any] | None, str | None]:
        """Summarize ``messages``; every compaction of this chat goes through here."""
        focus = await self._compaction_focus(focus)
        return await summarize_history(
            cap, messages, focus, context_window=self._context_window
        )

    async def _compaction_focus(self, focus: str | None) -> str | None:
        """A compaction's focus: the manual one, plus the chat's running goal.

        Every compaction path summarizes through ``_summarize_history``, so a
        goal run's summary keeps what the goal needs whether the context
        filled up mid-turn or the user asked for it. Best effort: a focus that
        cannot be read leaves the summary as it would have been.
        """
        source = getattr(self, "_goal_focus", None)
        goal: str | None = None
        if source is not None:
            try:
                goal = await source()
            except Exception:
                logger.warning("Goal compaction focus unavailable", chat_id=self.chat_id, exc_info=True)
        return "\n\n".join(text for text in (focus, goal) if text) or None

    def _compact_history(self) -> AsyncGenerator[dict[str, Any], None]:
        """Compact existing context without appending or generating a chat turn."""
        return compact_history(self)

    # ------------------------------------------------------------------
    # Build / rebuild
    # ------------------------------------------------------------------

    async def _heal_workspace_pool(self) -> None:
        """Best-effort force-heal of the workspace MCP pool before a run
        continues after a wait — ping and reconnect so the run doesn't trip
        over a silently dead transport as an opaque anyio TaskGroup error."""
        heal_mcp = getattr(self.workspace, "heal_mcp", None)
        if heal_mcp is None:
            return
        try:
            await heal_mcp(force=True)
        except Exception:
            logger.warning(
                "Pre-resume MCP heal failed",
                chat_id=self.chat_id,
                exc_info=True,
            )

    async def _ensure_built(self) -> None:
        await self._check_inputs()
        if (
            self._state
            in (
                ChatAgentState.IDLE,
                ChatAgentState.STREAMING,
                ChatAgentState.WAITING_FOR_APPROVAL,
            )
            and not self._invalidated
        ):
            return
        async with self._build_lock:
            if (
                self._state
                in (
                    ChatAgentState.IDLE,
                    ChatAgentState.STREAMING,
                    ChatAgentState.WAITING_FOR_APPROVAL,
                )
                and not self._invalidated
            ):
                return
            # Backstop: the handler below should always leave PREPARING, but
            # a build can still exit without its terminal event (a second
            # cancel during the handler's cleanup, or a cancel inside
            # prepare_succeeded), and the next prepare_requested would then
            # raise "Invalid ChatLifecycle event" and brick the chat. The build
            # lock is held here, so a still-PREPARING state means no build is
            # actually running: reset to UNBUILT and rebuild.
            if self._state == ChatAgentState.PREPARING:
                logger.warning(
                    "Recovered chat parked in PREPARING from an interrupted "
                    "build; resetting before rebuild",
                    chat_id=self.chat_id,
                )
                await self._abandon_build()
            await self._lifecycle_controller.prepare_requested()
            try:
                await self._build()
            except BaseException:
                # BaseException, not Exception: the turn's producer task is
                # cancelled when the client goes away (disconnect, chat switch,
                # app killed), and CancelledError mid-build used to skip this
                # handler and park the chat in PREPARING.
                await self._abandon_build()
                raise
            self._invalidated = False
            await self._lifecycle_controller.prepare_succeeded()

    async def _abandon_build(self) -> None:
        """Return a build that ended without prepare_succeeded to UNBUILT.

        A settings/provider failure does not transfer ownership of the
        existing runtime: keep its children and watches alive until a
        replacement can be built, or the chat is closed. _build assigns a
        runtime in one synchronous step, so an attached agent is always a
        complete runtime, never a half-built one.

        Each step is shielded so a further cancel cannot interrupt it; one that
        lands between the steps leaves the chat in PREPARING for the next
        build's backstop. The transition is conditional and atomic, so it is a
        no-op when a shielded transition left behind by an earlier cancel, or
        a close, already moved the chat out of PREPARING."""
        if self._agent is None:
            await asyncio.shield(self._stop_subagent_tasks())
            self._release_agent_state()
        await asyncio.shield(self._lifecycle_controller.prepare_failed_if_preparing())

    async def _build(self) -> None:
        runtime = await self._runtime_builder.build(owner=self)
        previous = self.task_managers()
        if runtime.backend is not getattr(self, "_backend", None):
            await self._stop_subagent_tasks()
            self._retained_task_managers = ()
        elif previous:
            replacements = [
                capability.task_manager for capability in runtime.capabilities
                if getattr(capability, "task_manager", None) is not None
            ]
            if replacements:
                # The locked upstream toolset closes over its manager. Share
                # the chat-owned registry so fresh tools can manage existing
                # children, while newly delegated work uses the rebuilt
                # configuration.
                owner = getattr(previous[0], "registry_owner", previous[0])
                for replacement in replacements:
                    share_task_registry(owner, replacement)
                    replacement.registry_owner = owner
                self._retained_task_managers = ()
            else:
                self._retained_task_managers = previous
        self._apply_built_runtime(runtime)

    def task_managers(self) -> tuple[Any, ...]:
        """Registries owned by this chat's subagent capabilities."""
        return tuple(
            manager for capability in getattr(self, "_capabilities", None) or []
            if (manager := getattr(capability, "task_manager", None)) is not None
        ) + getattr(self, "_retained_task_managers", ())

    async def _stop_subagent_tasks(self) -> None:
        managers = self.task_managers()
        listener = getattr(self, "_task_listener", None)
        if listener is not None:
            listener.forget_sources(self.chat_id, managers)
        tasks = []
        for manager in managers:
            for task_id, task in list(manager.tasks.items()):
                tasks.append(task)
                await manager.hard_cancel(task_id)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    def notification_task_snapshots(self) -> list[dict[str, Any]]:
        return self.background_task_snapshots() + subagent_task_snapshots(self.task_managers())

    def _reap_background(self, backend: Any) -> None:
        """Kill any background processes tracked by ``backend``.

        The backend tracks detached background shells in an in-memory
        registry; nothing else reaps them on teardown, so they would
        orphan (they run in their own session and outlive the runtime). Call
        this whenever a backend is being dropped — chat close, or a rebuild
        that replaces the backend. ``kill_all_background`` is a fast, synchronous
        killpg; best-effort so teardown never fails on it.
        """
        if backend is None:
            return
        reap = getattr(backend, "kill_all_background", None)
        if reap is None:
            return
        try:
            reap()
        except Exception:
            logger.warning("Failed to reap background processes", exc_info=True)

    def _shell_session(self) -> str | None:
        """Identity of the runtime session holding this chat's background work."""
        session = getattr(getattr(self, "_backend", None), "shell_session_id", None)
        return session if isinstance(session, str) else None

    def _turn_context(self) -> TurnContext:
        """What notes before a new turn compare against the last saved turn."""
        return TurnContext(shell_session=self._shell_session())

    def running_background_count(self) -> int:
        """Number of still-running background shells this chat's backend tracks.

        Purely in-memory (the backend tracks detached shells in ``_bg``);
        it is 0 once the backend is gone, so the value is only meaningful while
        the agent is live. Best-effort — never raise from a status poll.
        """
        backend = getattr(self, "_backend", None)
        lister = getattr(backend, "list_background", None)
        if lister is None:
            return 0
        try:
            return sum(1 for proc in lister() if getattr(proc, "running", False))
        except Exception:
            logger.warning("Failed to count background processes", exc_info=True)
            return 0

    def running_subagent_count(self) -> int:
        """Number of this chat's subagent tasks that have not finished.

        Read from the same task registry the task listener uses, so a handle
        counts as running exactly when the UI shows it running. Best-effort for
        the same reason as ``running_background_count``: a status poll must
        never raise.
        """
        total = 0
        try:
            for manager in self.task_managers():
                for handle in list(getattr(manager, "handles", {}).values()):
                    status = getattr(handle.status, "value", handle.status)
                    if status not in {"completed", "failed", "cancelled"}:
                        total += 1
        except Exception:
            logger.warning("Failed to count subagent tasks", exc_info=True)
            return 0
        return total

    def background_task_snapshots(self) -> list[dict[str, Any]]:
        """Per-task status + output tail for this chat's background shells."""
        backend = getattr(self, "_backend", None)
        snap = getattr(backend, "background_task_snapshots", None)
        if snap is None:
            return []
        try:
            return snap()
        except Exception:
            logger.warning("Failed to snapshot background processes", exc_info=True)
            return []

    def kill_background_shell(self, shell_id: str) -> bool:
        """Stop one background shell by id (user-initiated, from the panel).

        Delegates to the runtime backend's platform process-tree adapter.
        Returns ``True`` when the shell was still running and got stopped.
        Best-effort — never raise into the caller; a kill failure surfaces to
        the user as the shell simply still running.
        """
        backend = getattr(self, "_backend", None)
        killer = getattr(backend, "kill_background", None)
        if killer is None or not shell_id:
            return False

        try:
            return bool(killer(shell_id))
        except Exception:
            logger.warning("Failed to kill background shell %s", shell_id, exc_info=True)
            return False

    async def background_foreground_execution(self, exec_id: str) -> bool:
        """Move an eligible foreground execution or subagent owned by this chat."""
        if not exec_id:
            return False
        subagent = subagent_foreground.request_background(self.chat_id, exec_id)
        if subagent is not None:
            # Acknowledge only after the handoff has actually happened.
            await subagent.finished.wait()
            return subagent.handed_off
        mover = getattr(getattr(self, "_backend", None), "async_background_foreground", None)
        if mover is None:
            return False
        return bool(await mover(exec_id))

    def _apply_built_runtime(self, runtime: BuiltChatRuntime) -> None:
        # A rebuild that genuinely swaps the backend (only on a workspace-root
        # change; see ChatRuntimeBuilder) must reap the outgoing one. The common
        # rebuild reuses the same backend object, so this is a no-op there.
        old_backend = getattr(self, "_backend", None)
        if old_backend is not None and old_backend is not runtime.backend:
            listener = getattr(self, "_task_listener", None)
            if listener is not None:
                listener.forget_chat(self.chat_id, backend=old_backend)
            self._reap_background(old_backend)
        self.workspace_id = runtime.workspace_id
        self.workspace = runtime.workspace
        self._user_id = runtime.user_id
        self._user_email = runtime.user_email
        self._client_context = runtime.client_context
        self._composer_prefs = runtime.composer_prefs
        if runtime.llm_id != self._llm_id:
            self._context_ledger = ContextTokenLedger()
        self._llm_id = runtime.llm_id
        self._llm_display_name = runtime.llm_display_name
        self._llm_is_user_configured = runtime.llm_is_user_configured
        self._custom_recovery_fingerprint = runtime.custom_recovery_fingerprint
        self._harness_mode = runtime.harness_mode
        self._agent = runtime.agent
        self._model = runtime.model
        self._backend = runtime.backend
        task_change = getattr(self, "_task_change", None)
        if task_change is not None and hasattr(runtime.backend, "on_task_change"):
            chat_id = self.chat_id
            runtime.backend.on_task_change = lambda: task_change(chat_id)
        self._permissions = runtime.permissions
        self._context_window = runtime.context_window
        self._compact_threshold = runtime.compact_threshold
        self._capabilities = runtime.capabilities
        self._share_context_ledger()
        self._reasoning_profile = runtime.reasoning_profile
        self._reasoning_capability = self._reasoning_for(runtime.composer_prefs)
        self._mcp_toolsets = tuple(runtime.mcp_toolsets)
        self._built_inputs = runtime.inputs
        self._track_default_mcp(runtime.missing_default_mcp)
        self._memory_repository = runtime.memory_repository
        self._plan_store = runtime.plan_store
        self._instructions = runtime.instructions

    def _release_agent_state(self) -> None:
        self._agent = None
        self._model = None
        self._capabilities = None
        self._retained_task_managers = ()
        self._reasoning_capability = None
        self._mcp_toolsets = None
        self._built_inputs = None
        self._missing_default_mcp = ()
        self._default_mcp_failures = 0
        self._instructions = None
        if self.workspace is not None:
            try:
                self.workspace.detach_chat_agent(self.chat_id)
            except Exception:
                pass
        self.workspace = None

    def _enrich_tool_result_with_mcp_app(
        self,
        wire_event: dict[str, Any],
    ) -> dict[str, Any]:
        if wire_event.get("type") != "tool_result":
            return wire_event
        if self.workspace is None:
            return wire_event
        tool_name = wire_event.get("name")
        if not isinstance(tool_name, str):
            return wire_event
        ui_info = self.workspace.get_tool_ui_info(tool_name)
        if ui_info is None:
            return wire_event
        existing_mcp_app = wire_event.get("mcp_app")
        if isinstance(existing_mcp_app, dict):
            existing_server_id = existing_mcp_app.get("serverId")
            if isinstance(existing_server_id, str) and existing_server_id.strip():
                return wire_event
            resource_uri = existing_mcp_app.get("resourceUri")
            if not isinstance(resource_uri, str) or not resource_uri:
                resource_uri = ui_info.resource_uri
            return {
                **wire_event,
                "mcp_app": {
                    **existing_mcp_app,
                    "resourceUri": resource_uri,
                    "serverId": ui_info.server_alias,
                },
            }
        return {
            **wire_event,
            "mcp_app": {
                "resourceUri": ui_info.resource_uri,
                "serverId": ui_info.server_alias,
            },
        }

    @staticmethod
    def _persist_enriched_tool_result_mcp_app(
        translator: StreamEventTranslator,
        wire_event: dict[str, Any],
    ) -> None:
        """Carry late workspace MCP app enrichment into committed content parts."""
        if wire_event.get("type") != "tool_result":
            return
        mcp_app = wire_event.get("mcp_app")
        if not isinstance(mcp_app, dict):
            return
        call_id = wire_event.get("call_id")
        if not isinstance(call_id, str) or not call_id:
            return
        persisted = getattr(translator, "persisted", None)
        tool_calls = getattr(persisted, "tool_calls", None)
        if not isinstance(tool_calls, list):
            return
        for tool_call in tool_calls:
            if isinstance(tool_call, dict) and tool_call.get("id") == call_id:
                tool_call["mcp_app"] = mcp_app
                break

    # ------------------------------------------------------------------
    # Per-turn streaming (the turn itself is in ``chat/turn``)
    # ------------------------------------------------------------------

    async def _bind_active_scratchpad_scope(
        self,
        workspace_id: str,
        *,
        unsaved_refs: Sequence[ScratchRefInput] = (),
    ) -> ScratchpadRunScope | None:
        """Bind the manifest projection reachable from active durable history.

        This is deliberately called after every segment rotation as well as at
        turn start. A compaction may drop structured references, and the same
        Pydantic-AI run can issue another model request after that rotation.
        Rebinding keeps the dynamic instructions and attached-folder grants
        aligned with the newly active history. Claimed local files live in the
        Chat-wide read-only ``agent/inputs`` root configured by the backend.

        ``unsaved_refs`` are references steered into the running turn. They
        reach durable history only when the turn is saved, so a rebind in the
        middle of the turn must keep them rather than treat them as withdrawn.
        """

        if self._scratchpad is None:
            return None
        active_parts = await self._message_store.read_active_scratch_ref_parts(
            workspace_id=workspace_id,
            chat_id=self.chat_id,
        )
        active_refs = {
            part["ref_id"]: ScratchRefInput(
                scratch_type=part["scratch_type"],
                ref_id=part["ref_id"],
            )
            for part in active_parts
        }
        active_refs.update({ref.ref_id: ref for ref in unsaved_refs})
        scope = await self._scratchpad.bind_chat(
            workspace_id,
            self.chat_id,
            list(active_refs.values()),
        )
        input_directories = [
            reference.local_path
            for reference in scope.references
            if reference.local_path is not None
            and isinstance(getattr(reference, "target", None), LocalPathTarget)
        ]
        configure_projection = getattr(
            self._backend,
            "set_scratchpad_input_projection",
            None,
        )
        if callable(configure_projection):
            configure_projection(
                files=[],
                directories=input_directories,
            )
        else:
            configure_inputs = getattr(
                self._backend,
                "set_scratchpad_input_files",
                None,
            )
            if callable(configure_inputs):
                configure_inputs([])
        return scope

    def _stream_turn(self, **request: Any) -> AsyncGenerator[dict[str, Any], None]:
        """Run one turn; ``request`` holds the fields of a ``TurnRequest``."""
        return TurnRunner(self, TurnRequest(**request)).stream()
