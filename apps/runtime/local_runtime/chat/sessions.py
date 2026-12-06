"""SessionManager — composition root for chat lifecycle and prompt runs.

Holds the shared services (auth, gateway proxy, message store, workspace
registry, chat repository, chat-agent registry) and turns ``run_prompt`` calls
into ``ChatAgent.run_turn`` calls. The chat agent itself owns its long-lived
``pydantic_ai.Agent``, capabilities, and harness backend; this manager just
wires emitters and dispatches turns.
"""

from __future__ import annotations

import asyncio
import json
import time
import uuid
import weakref
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Sequence
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

import structlog
from cairnly_sdk.chat import ChatService
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage
from cairnly_sdk.elicitation import ElicitationRequest, ElicitationResponse
from cairnly_sdk.mcp.elicitation import (
    reset_current_elicitation_emitter,
    set_current_elicitation_emitter,
)

from local_runtime.auth.facade import AuthFacade
from local_runtime.chat import admission as session_admission
from local_runtime.chat.admission import ActiveWorkspaceAgentsError as ActiveWorkspaceAgentsError
from local_runtime.chat.admission import _ChatAdmission, _is_runtime_turn_source
from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.goal import (
    MAX_OBJECTIVE_CHARS,
    RETRY_LIMIT,
    TASKS_UNREADABLE,
    GoalConflict,
    GoalEvaluator,
    GoalPhase,
    GoalRecord,
    GoalStore,
    StaleGoalRevision,
    TurnFailure,
    advance,
    checkin_prompt,
    classify_turn_failure,
    goal_compaction_focus,
    goal_evidence,
    goal_notice,
    goal_runtime_event,
    model_for_chat,
    resume_prompt,
    retry_prompt,
    retry_wait,
    running_task_lines,
    status_payload,
)
from local_runtime.chat.model_fallback import persist_fallback_selection
from local_runtime.chat.recovery_coordinator import RecoveryCoordinator, RecoveryDeferred
from local_runtime.chat.registry import ChatAgentRegistry
from local_runtime.chat.repository import ChatRepository
from local_runtime.chat.services import ChatServices
from local_runtime.chat.stream.events import from_wire
from local_runtime.chat.stream.generator_adapter import stream_as_generator
from local_runtime.chat.stream.policies import DropOldest
from local_runtime.chat.stream.stream import ChatStream
from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
from local_runtime.chat.stream.usage_subscriber import UsageSubscriber, coerce_tokens
from local_runtime.chat.suggestions import PromptSuggester
from local_runtime.chat.titles import ChatTitlePublisher, ChatTitler
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.schema import ChatLifecycleSnapshot
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.composer import normalize_composer_preferences
from local_runtime.customization.goal_mode import (
    GoalModePreferences,
    goal_checkin_minutes,
    load_goal_mode_preferences,
)
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.gateway.proxy import GatewayProxy
from local_runtime.harness.hooks import (
    SESSION_END_BUDGET_SECONDS,
    SESSION_END_MAX_BUDGET_SECONDS,
    HookEvent,
    hooks_for,
    load_hooks,
    payload_for,
    run_hooks,
)
from local_runtime.harness.task_listener import BackgroundTaskListener, TaskWakeup
from local_runtime.llm.registry import LlmRegistry
from local_runtime.manager.archives import workspace_archived
from local_runtime.manager.context import is_manager_chat_id
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.chat.recovery import ChatHistoryRecovery
from local_runtime.persistence.chat.request_recovery import (
    RecoveryCheckpoint,
    RecoveryStore,
    conversation_revision,
)
from local_runtime.persistence.sql.chat_store import SqliteChatStore
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.plugins.manager import PluginManager
from local_runtime.runtime.periodic import PeriodicTask
from local_runtime.scratchpad.contracts import ScratchpadConversationSnapshot
from local_runtime.scratchpad.conversation_snapshot import render_conversation_snapshot
from local_runtime.scratchpad.schema import (
    ScratchpadConversationCandidate,
    ScratchRefInput,
)
from local_runtime.scratchpad.service import ScratchpadService
from local_runtime.settings import RuntimeSettings
from local_runtime.workspace.registry import WorkspaceRegistry

if TYPE_CHECKING:
    from cairnly_sdk.chat.protocols import ChatStoreProtocol

    from local_runtime.mcp.lifecycle import McpConnectionCallback

logger = structlog.get_logger(__name__)

# What the client reads as the end of the whole stream. On either of these it
# drops the chat's live handler: the composer stops queueing and sends the next
# message straight at a chat the runtime is still holding, which the transport
# rejects with "A stream is already active for this chat". A goal run spans
# several turns inside one stream, each ending with its own, so a run would
# lock the user out of their own chat from its second turn onwards. Held and
# emitted once, at the real end of the run -- see ``run_prompt``.
_TERMINAL_EVENT_TYPES = frozenset({"done", "error"})


class _HookRefusal(Exception):
    """A UserPromptSubmit hook refused the turn, as opposed to our code
    failing. Only this one reaches the user; anything else is logged and
    the prompt goes through."""


# How a stopped turn ends: the user pressed Stop, or the app stopped the turn
# itself. Either way it is not evidence, and the goal must not carry on past it.
_STOPPED_FINISH_REASONS = frozenset({"user_stopped", "interrupted"})

def _resume_turn(record: GoalRecord) -> tuple[str, dict[str, Any]]:
    """The prompt and runtime event of the turn a Resume starts."""

    return resume_prompt(record), goal_runtime_event(
        "Goal resumed",
        record=record,
        step="resume",
        instruction=record.last_verdict.reason if record.last_verdict else None,
    )


def _verdict_line(record: GoalRecord, verdict: Any, continuing: bool) -> str:
    """The plain-text transcript line for a judged round (clients build their own)."""

    head = f"Round {record.rounds}"
    if verdict.verdict.value == "met":
        return f"{head} · Goal met"
    if verdict.verdict.value == "impossible":
        return f"{head} · Goal can't be met"
    if not continuing:
        return f"{head} · Goal not met, paused"
    if record.phase is GoalPhase.PAUSED:
        return f"{head} · Limit reached, wrapping up"
    return f"{head} · Goal not met, continuing"


# "Not passed" for `update_goal`, where None means "remove the token budget".
_UNSET: Any = object()


def _validate_objective(objective: str) -> None:
    """Every way a condition is set or edited checks it the same way.

    A blank condition would store a record `GoalRecord.from_json` then refuses
    to read -- a goal that exists on disk, is invisible to the loop, and cannot
    be cleared because nothing can see it.
    """

    if not objective or not objective.strip():
        raise ValueError("A goal needs a completion condition.")
    if len(objective.strip()) > MAX_OBJECTIVE_CHARS:
        raise ValueError(
            f"Goal condition is too long "
            f"({len(objective.strip())} > {MAX_OBJECTIVE_CHARS} characters)."
        )


@dataclass(slots=True)
class _TurnWatch:
    """What a turn's events say about it, for the goal loop's next decision."""

    # Whether it did any work: a turn that only talks must not look like
    # progress to the no-progress guard.
    used_tools: bool = False
    # A failed turn must not be judged as an ordinary one.
    failure: TurnFailure | None = None
    stopped: bool = False

    def observe(self, event: dict[str, Any]) -> None:
        kind = event.get("type")
        if kind == "tool_call":
            self.used_tools = True
        elif kind == "done" and event.get("finish_reason") in _STOPPED_FINISH_REASONS:
            self.stopped = True
        self.failure = classify_turn_failure(event) or self.failure


class SessionManager:
    """Wires services and dispatches prompts to long-running ``ChatAgent``s."""

    def __init__(
        self,
        settings: RuntimeSettings,
        db: Any,
        *,
        runtime_events: RuntimeEventApp | None = None,
        session_factory: Any = None,
        mcp_error_callback: (Callable[[str, str, str], Awaitable[None]] | None) = None,
        emit_stream_event: (Callable[[str, str, dict[str, Any]], Awaitable[None]] | None) = None,
        watch_callback: Callable[[str], Awaitable[None]] | None = None,
        mcp_connection_callback: (McpConnectionCallback | None) = None,
        global_mcp: Any | None = None,  # GlobalMcpService
        task_wakeup: Callable[[TaskWakeup], Awaitable[bool]] | None = None,
        start_runtime_turn: (
            Callable[[str, str, dict[str, Any]], Awaitable[bool]] | None
        ) = None,
    ) -> None:
        self.recovery_store = RecoveryStore(settings.resolved_data_dir)
        self.recovery_owner = uuid.uuid4().hex
        self.model_recovery: RecoveryCoordinator | None = None
        self.settings = settings
        from local_runtime.acp.registry import HarnessRegistry

        self.harnesses = HarnessRegistry(settings.acp_harnesses, data_dir=settings.resolved_data_dir)
        self.global_mcp = global_mcp
        # Inert until the app starts it (main.py).
        self.plugins = PluginManager(settings.resolved_data_dir)
        self.db = db
        self.session_factory = session_factory
        self._workspace_lifecycle_locks: dict[str, asyncio.Lock] = {}
        self._workspace_retirements: dict[tuple[str, str], int] = {}
        self._workspace_retirement_locks: dict[tuple[str, str], asyncio.Lock] = {}
        self._workspace_turn_reservations: dict[str, int] = {}
        self._workspace_turn_scopes: dict[str, tuple[str, str]] = {}
        self.active_prompt_chat_ids: Callable[[], set[str]] = set
        self._emit_stream_event = emit_stream_event
        self._runtime_events = runtime_events or RuntimeEventApp()
        self._lifecycle_publisher = ChatLifecyclePublisher(self._runtime_events)
        self._lifecycle_snapshot_reader = ChatLifecycleSnapshotReader(self._runtime_events)

        self.auth = AuthFacade(settings, db, session_factory=session_factory)
        from local_runtime.bots.bootstrap import create_bot_services
        self.bots, self.bot_interactions = create_bot_services(settings, self.auth, session_factory)
        self.gateway = GatewayProxy(settings, self.auth)
        self.llm_registry = LlmRegistry(settings=settings, gateway=self.gateway, auth=self.auth)
        self.store = SqliteChatStore(session_factory)
        # chat_id -> workspace root, for hook discovery (see _workspace_root_for).
        self._hook_roots: dict[str, Path | None] = {}
        # The runtime keeps messages in its MessageStore, not the chat store: only
        # ChatService's chat-level operations are used, which SqliteChatStore has.
        self.chat_service = ChatService(store=cast("ChatStoreProtocol", self.store))
        self.message_store = MessageStore(
            data_root=settings.resolved_data_dir,
            sessionmaker=session_factory,
        )
        self.chat_meta_store = ChatMetaStore(data_root=settings.resolved_data_dir)
        self.chat_history_recovery = ChatHistoryRecovery(
            data_root=settings.resolved_data_dir,
            db_path=settings.db_path,
            session_factory=session_factory,
        )
        self.workspace_store = WorkspaceStore(session_factory, recovery_store=self.recovery_store)
        self.scratchpad = ScratchpadService(
            settings.resolved_data_dir,
            workspace_store=self.workspace_store,
            current_user_resolver=self._scratchpad_current_user,
            chat_ownership_resolver=self.store.get_chat_ownership,
            conversation_snapshot_resolver=self._scratchpad_conversation_snapshot,
            conversation_catalog_resolver=self._scratchpad_conversation_catalog,
        )
        self.workspace_registry = WorkspaceRegistry(
            auth=self.auth,
            llm_registry=self.llm_registry,
            mcp_error_callback=mcp_error_callback,
            watch_callback=watch_callback,
            mcp_connection_callback=mcp_connection_callback,
            global_mcp=global_mcp,
        )
        self.chat_repository = ChatRepository(
            settings=settings,
            store=self.store,
            chat_service=self.chat_service,
            message_store=self.message_store,
            chat_meta_store=self.chat_meta_store,
            auth=self.auth,
            gateway=self.gateway,
            workspace_store=self.workspace_store,
            session_factory=session_factory,
            scratchpad=self.scratchpad,
            workspace_lifecycle_lock=self.workspace_lifecycle_lock,
        )
        self.chat_agents = ChatAgentRegistry()
        self.task_listener = BackgroundTaskListener(task_wakeup)
        from local_runtime.persistence.sql.steering_queue_store import SqliteSteeringQueueStore
        self.steering_queue = SqliteSteeringQueueStore(session_factory)
        from local_runtime.chat.task_records import BackgroundTaskRecorder
        from local_runtime.persistence.sql.background_task_store import SqliteBackgroundTaskStore
        self.background_task_store = SqliteBackgroundTaskStore(session_factory)
        self._task_recorder = BackgroundTaskRecorder(self.background_task_store)
        # Work an earlier Runtime process left running, per chat.
        self._interrupted_tasks: dict[str, list[dict]] = {}
        self.goal_store = GoalStore(self.store)
        self.goal_evaluator = GoalEvaluator(
            model_for=self._goal_model,
        )
        # Armed is process-local and starts empty, which is the point: a goal
        # restored from disk is active but not armed, so reopening a chat never
        # starts work while nobody is watching. The user arms it by setting or
        # resuming the goal in this process.
        self._armed_goals: set[str] = set()
        # Set when a goal is disarmed, so a loop waiting between turns -- on
        # the evaluator, or on a retry backoff -- stops at once, not after it.
        self._goal_disarmed: dict[str, asyncio.Event] = {}
        # Starts a turn on an idle chat the way a task wakeup does; the server
        # owns streams, so it is handed in. None in tests and the SDK.
        self._start_runtime_turn = start_runtime_turn
        # Armed goals whose turn could not start because the chat was busy;
        # the server starts it when the chat goes idle (claim_pending_goal_turn).
        self._goal_turn_pending: set[str] = set()
        self.chat_titler = ChatTitler(
            store=self.store,
            llm_registry=self.llm_registry,
            publisher=ChatTitlePublisher(self._runtime_events),
            enabled=settings.auto_title_chats,
        )
        self.prompt_suggester = PromptSuggester(
            store=self.store,
            message_store=self.message_store,
            meta_store=self.chat_meta_store,
            llm_registry=self.llm_registry,
        )
        self._turn_holds: set[str] = set()
        self._turns_resumed = asyncio.Event()
        self._turns_resumed.set()
        self._chat_admissions: dict[str, _ChatAdmission] = {}
        from local_runtime.manager.index import ChatContextIndex
        from local_runtime.manager.service import ManagerService
        self.chat_context_index = ChatContextIndex(self)
        self.manager_thread = ManagerService(self)
        self.chat_repository.context_index = self.chat_context_index
        self.chat_repository.on_archive = self.chat_context_index.remove_chat
        # Strong refs to in-flight warm-ups so they aren't GC'd mid-connect.
        self._warm_tasks: set[asyncio.Task[None]] = set()
        # Background-task broadcasting: a light poll emits each chat's background
        # shells (status + output tail) on change — covering output growth and
        # auto-exit while idle, which nothing else notifies about. Cache the last
        # emitted signature per chat so unchanged chats produce no socket
        # traffic, and stamp each shell's first-seen time for elapsed display.
        self._bg_count_poll: PeriodicTask | None = None
        self._last_bg_sigs: dict[str, tuple] = {}
        # Per chat, the activity revision of each child last sent to clients.
        self._sent_activity: dict[str, dict[str, int]] = {}
        self._task_elicitations: dict[str, dict[str, dict]] = {}
        self._bg_started_at: dict[str, float] = {}
        self._bg_ended_at: dict[str, float] = {}
        # Pushed task changes refresh only their chat, one refresh at a time.
        self._task_loop: asyncio.AbstractEventLoop | None = None
        self._task_refresh_lock = asyncio.Lock()
        self._pending_task_refreshes: set[str] = set()
        self._task_refresh_tasks: set[asyncio.Task[None]] = set()
        self._hooked_child_tasks: weakref.WeakSet[asyncio.Future] = weakref.WeakSet()

    async def _scratchpad_current_user(self) -> str:
        user_id, _ = await self.auth.effective_identity()
        return user_id

    async def _scratchpad_conversation_snapshot(
        self,
        _destination_workspace_id: str,
        source_chat_id: str,
    ) -> ScratchpadConversationSnapshot:
        """Build a user-visible transcript after current-user authorization."""

        chat = await self.chat_repository.get_chat(source_chat_id)
        lines = await self.chat_repository.get_ui_messages(source_chat_id)
        messages = load_for_ui(lines, chat_id=source_chat_id)
        source_workspace_id = await self.chat_repository.get_chat_workspace_id(source_chat_id)
        if source_workspace_id is None:
            raise KeyError(source_chat_id)
        source_workspace = await self.workspace_store.get(source_workspace_id)
        workspace_path = str(source_workspace.cwd or source_workspace.workspace_root)
        display_name = " ".join((chat.title or "Untitled conversation").split())[:180]
        display_name = display_name or "Untitled conversation"
        return ScratchpadConversationSnapshot(
            display_name=display_name,
            content=render_conversation_snapshot(
                display_name,
                messages,
                started_at=chat.created_at,
                workspace_path=workspace_path,
            ),
        )

    async def _scratchpad_conversation_catalog(
        self,
        query: str | None,
        limit: int,
    ) -> list[ScratchpadConversationCandidate]:
        """List current-user Chats across every workspace on this Runtime."""

        chats = (
            await self.chat_repository.search_chats(query, limit=limit)
            if query is not None
            else await self.chat_repository.list_chats(limit=limit)
        )
        candidates: list[ScratchpadConversationCandidate] = []
        for chat in chats:
            workspace_id = await self.chat_repository.get_chat_workspace_id(chat.chat_id)
            if workspace_id is None:
                continue
            try:
                workspace = await self.workspace_store.get(workspace_id)
            except KeyError:
                continue
            raw_workspace_label = str(workspace.cwd or workspace.workspace_root or workspace_id)
            normalized_path = raw_workspace_label.rstrip("/\\")
            workspace_label = (
                normalized_path.replace("\\", "/").rsplit("/", 1)[-1]
                if normalized_path
                else raw_workspace_label
            )
            workspace_label = " ".join(workspace_label.split())[:120] or "Workspace"
            title = " ".join((chat.title or "Untitled conversation").split())[:180]
            candidates.append(
                ScratchpadConversationCandidate(
                    chat_id=chat.chat_id,
                    title=title or "Untitled conversation",
                    workspace_id=workspace_id,
                    workspace_label=workspace_label,
                    created_at=chat.created_at,
                    updated_at=chat.updated_at,
                )
            )
        return candidates

    # ------------------------------------------------------------------
    # Per-chat dispatch
    # ------------------------------------------------------------------

    def workspace_lifecycle_lock(self, workspace_id: str) -> asyncio.Lock:
        return session_admission.workspace_lifecycle_lock(self, workspace_id)

    def workspace_retirement(self, user_id: str, workspace_id: str) -> AbstractAsyncContextManager[None]:
        return session_admission.workspace_retirement(self, user_id, workspace_id)

    def workspace_retirement_in_progress(self, user_id: str, workspace_id: str) -> bool:
        return session_admission.workspace_retirement_in_progress(self, user_id, workspace_id)

    def workspace_pending_chat_ids(self) -> set[str]:
        return session_admission.workspace_pending_chat_ids(self)

    async def _validate_chat_turn_admission(self, chat_id: str, owner_id: str, workspace_id: str) -> None:
        """Check turn authority while the caller holds the workspace lock."""
        current_user_id, _ = await self.auth.effective_identity()
        if current_user_id != owner_id:
            raise PermissionError("Chat belongs to a different authenticated user")
        chat = await self.chat_service.get_chat(chat_id, owner_id)
        if chat.status != "active":
            raise PermissionError("Chat is archived; restore it before starting a turn")
        if await workspace_archived(self, owner_id, workspace_id):
            raise PermissionError("Workspace is archived; restore it before starting a turn")
        current_user_id, _ = await self.auth.effective_identity()
        if current_user_id != owner_id:
            raise PermissionError("Chat belongs to a different authenticated user")

    def _reserve_chat_turn(self, chat_id: str) -> AbstractAsyncContextManager[tuple[str, str]]:
        return session_admission._reserve_chat_turn(self, chat_id)

    def _resume_manager_scope(
        self, chat_id: str, *, user_message_id: str | None = None,
        read_only: bool | None = None, approval_request_id: str | None = None,
    ) -> AbstractAsyncContextManager[None]:
        return session_admission._resume_manager_scope(
            self, chat_id, user_message_id=user_message_id, read_only=read_only,
            approval_request_id=approval_request_id,
        )

    def _manager_prompt_scope(
        self, chat_id: str, *, mode: str, parent_message_id: str | None,
        submission_id: str | None,
    ) -> AbstractAsyncContextManager[None]:
        return session_admission._manager_prompt_scope(
            self, chat_id, mode=mode, parent_message_id=parent_message_id, submission_id=submission_id,
        )

    async def compact_chat(self, chat_id: str) -> dict[str, Any]:
        if self.holding_new_turns:
            raise ValueError("Model requests are unavailable; try again after reconnecting.")
        async with self._reserve_chat_turn(chat_id):
            agent = await self._get_or_build_agent(chat_id)
            result: dict[str, Any] | None = None
            async with asyncio.timeout(300):
                async for event in agent.run_turn(prompt=None, mode="compact"):
                    if event["type"] == "compaction_finished":
                        result = event
        if result is None:
            raise RuntimeError("Compaction ended without a result.")
        return result

    async def run_prompt(
        self,
        chat_id: str,
        *,
        prompt: str | None,
        submission_id: str | None = None,
        submission_payload_hash: str | None = None,
        runtime_event: dict[str, Any] | None = None,
        mode: str = "append",
        parent_message_id: str | None = None,
        harness_mode: str | None = None,
        llm_id: str | None = None,
        extra_tool_server_ids: list[str] | None = None,
        images: list[dict[str, Any]] | None = None,
        queue_id: str | None = None,
        scratch_draft_id: str | None = None,
        scratch_refs: list[ScratchRefInput] | None = None,
        scheduled_task: dict[str, Any] | None = None,
        before_turn: Callable[[], Awaitable[None]] | None = None,
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Resolve the chat's agent and stream its turn events.

        ``scheduled_task`` is set when the prompt is a scheduled task's
        instructions starting a run (see ``turn_notes.scheduled_task_note``).

        ``harness_mode`` / ``llm_id`` / ``extra_tool_server_ids`` are accepted
        to keep the wire protocol stable but are no longer applied per-call —
        chat composer prefs are the single source for mode + model. Update
        them via ``PATCH /chats/{id}`` to change behavior.
        """
        if is_manager_chat_id(chat_id) and runtime_event is not None:
            owner, _ = await self.store.get_chat_ownership(chat_id)
            if not await self.manager_thread.worker_events.trusted(owner, runtime_event):
                raise ValueError("Space Assistant requires an admitted user turn or verified worker feedback.")
        # Hold gate: while the network/auth sagas have paused the runtime
        # (offline / session lost), reject new turns at the door rather than
        # building an agent and starting a turn that cannot reach the gateway
        # (CR-002). Turns resume once ``release_new_turns``/``resume`` is called.
        if self.holding_new_turns:
            raise RuntimeError(
                "New turns are held while offline or the session is unavailable; "
                "they resume on reconnect."
            )

        async with self._admit_chat_turn(chat_id), self._reserve_chat_turn(chat_id) as (owner_id, workspace_id), self._manager_prompt_scope(
            chat_id, mode=mode, parent_message_id=parent_message_id, submission_id=submission_id,
        ):
            if before_turn is not None:
                await before_turn()
                async with self.workspace_lifecycle_lock(workspace_id):
                    await self._validate_chat_turn_admission(chat_id, owner_id, workspace_id)
            # Hooks can execute commands. Queue replay must pass the same
            # ownership/archive admission as a new prompt before running them.
            prompt = await self._run_user_prompt_submit_hooks(chat_id, prompt)
            # A cold chat has no agent for account-switch cancellation to stop.
            # Recheck after hooks without holding the lifecycle lock over them.
            async with self.workspace_lifecycle_lock(workspace_id):
                await self._validate_chat_turn_admission(chat_id, owner_id, workspace_id)
            if is_manager_chat_id(chat_id):
                chat = await self.store.get_chat_by_id(chat_id)
                await self.manager_thread.validate_manager_chat(chat)
            agent = await self._get_or_build_agent(chat_id)

            watch = _TurnWatch()
            forwarded_terminal = False
            # The terminal event of whichever turn ran last, withheld while a goal
            # run may take more turns and emitted once at the end. A chat with no
            # goal never withholds anything: nothing follows its turn, so the
            # event goes straight out as it always has.
            terminal: dict[str, Any] | None = None
            async for event in self._stream_agent_turn(
                chat_id,
                lambda: agent.run_turn(
                    prompt=prompt,
                    submission_id=submission_id,
                    submission_payload_hash=submission_payload_hash,
                    runtime_event=runtime_event,
                    mode=mode,
                    parent_message_id=parent_message_id,
                    images=images,
                    queue_id=queue_id,
                    scratch_draft_id=scratch_draft_id,
                    scratch_refs=scratch_refs,
                    scheduled_task=scheduled_task,
                ),
            ):
                # Once the prompt is durable, a chat still on a placeholder title
                # gets one from its own model, beside the turn, and a suggestion
                # for the previous reply is moot. A duplicate commit replays an
                # earlier submission and starts nothing.
                if event.get("type") == "prompt_committed" and not event.get("duplicate"):
                    self.chat_titler.prompt_committed(chat_id, prompt)
                    self.prompt_suggester.cancel(chat_id)
                watch.observe(event)
                # Asked when the event arrives rather than before the turn: a
                # goal can be set from another window while this turn runs, and
                # the loop below would then take rounds the client was told were
                # never coming.
                if event.get("type") in _TERMINAL_EVENT_TYPES:
                    if chat_id in self._armed_goals:
                        terminal = event
                        continue
                    forwarded_terminal = True
                yield event

            if forwarded_terminal:
                # The client has been told this stream is over, so no round may
                # run in it. A goal armed meanwhile (set from another window
                # while that `done` went out) stays armed and runs from the
                # prompt that set it, which is queued behind this turn.
                return

            async for event in self._run_goal_rounds(
                chat_id, agent, watch.used_tools, watch.failure, stopped=watch.stopped
            ):
                # The rounds' turns stream through here too, each with a terminal
                # event of its own. Keeping the latest is what makes a retried
                # failure come out right: the `error` that was retried is replaced
                # by the `done` of the turn that succeeded, so a run that recovered
                # does not end up looking failed, and one that never recovered
                # still reports the error it died on.
                if event.get("type") in _TERMINAL_EVENT_TYPES:
                    terminal = event
                    continue
                yield event
            # Unconditional: every path that withholds an event arrives here, so
            # the client is never left waiting on a stream that already ended.
            if terminal is not None:
                yield terminal

    async def _goal_evidence(self, chat_id: str) -> str:
        """What the evaluator is shown for the turn that just finished.

        Nothing else: it calls no tools and reads no files, so a condition has
        to name something the agent's own output can show.
        """

        try:
            _owner, workspace_id = await self.store.get_chat_ownership(chat_id)
            lines = await self.message_store.read_ui_history(
                workspace_id=workspace_id, chat_id=chat_id
            )
        except Exception:
            logger.debug("goal.transcript_unavailable", chat_id=chat_id, exc_info=True)
            return ""
        return goal_evidence(load_for_ui(lines or [], chat_id=chat_id))

    async def _run_goal_rounds(
        self,
        chat_id: str,
        agent: Any,
        used_tools: bool,
        failure: TurnFailure | None = None,
        *,
        stopped: bool = False,
    ) -> AsyncIterator[dict[str, Any]]:
        """Keep taking turns while the goal says to.

        One round per iteration: evaluate what just happened, fold it into the
        record, checkpoint it, and either stop or run another turn with the
        evaluator's reason as the instruction.

        The checkpoint is written *before* the next turn starts, so a crash
        resumes at the last completed round rather than a half-finished one.
        """

        if is_manager_chat_id(chat_id):
            # A record from an older runtime cannot turn Coordinator into an
            # unattended worker, even if a stale caller armed it in memory.
            self._disarm_goal(chat_id)
            return

        while True:
            # This loop carries the goal on, so a turn a refused Resume left
            # owed is this round, not one more after the run.
            self._goal_turn_pending.discard(chat_id)
            if chat_id not in self._armed_goals:
                # Restored but not armed, paused, or no goal at all: nothing
                # runs until the user says go. Checked before the store is
                # read, so a chat without a goal -- nearly every turn -- pays
                # nothing for goal mode.
                return
            record = await self.goal_store.get(chat_id)
            if record is None or not record.is_runnable:
                self._disarm_goal(chat_id)
                return

            # A stopped turn is the user's answer to "keep going?". It is not
            # evidence either, so it is not judged: the goal pauses, and Resume
            # carries it on.
            if stopped:
                await self._pause_goal_quietly(chat_id)
                return

            # A turn that failed is not a round. The agent yields an error and
            # returns rather than raising, so without this the loop would judge
            # a transcript whose last entry is that error, get `not_yet`, and
            # start another turn into the same wall -- for the whole budget.
            if failure is not None:
                retry = (
                    not failure.clears and record.retries < RETRY_LIMIT
                )
                if not retry:
                    async for event in self._goal_turn_failed(chat_id, record, failure):
                        yield event
                    return
                # A failure that tends to clear on its own -- an overloaded
                # upstream, a dropped connection -- gets another go rather than
                # stopping the run. Claude Code retries three times before
                # pausing, for the reason the third attempt makes plain: a
                # failure still there after three is not clearing by itself.
                attempt = record.retries + 1
                wait = self._goal_retry_wait(attempt)
                try:
                    stored = await self._goal_put(
                        chat_id, record.next_revision(retries=attempt), record
                    )
                except StaleGoalRevision:
                    continue
                if stored is None:
                    return
                record = stored
                logger.info(
                    "goal.retrying", chat_id=chat_id, attempt=attempt, wait_seconds=wait
                )
                yield {
                    "type": "goal_retry",
                    "chat_id": chat_id,
                    "attempt": attempt,
                    "max_attempts": RETRY_LIMIT,
                    "wait_seconds": wait,
                    "reason": failure.reason,
                    "note": (
                        f"Goal still active: {failure.reason}. Retrying in {wait}s "
                        f"(attempt {attempt} of {RETRY_LIMIT})."
                    ),
                    "message": await self._goal_notice(
                        chat_id,
                        f"Turn failed · retrying in {wait}s ({attempt}/{RETRY_LIMIT})",
                        kind="goal_notice",
                        event="retry",
                        attempt=attempt,
                        max_attempts=RETRY_LIMIT,
                        wait_seconds=wait,
                        reason=failure.reason,
                    ),
                }
                waited, _ = await self._while_armed(chat_id, asyncio.sleep(wait))
                if not waited:
                    # Disarmed during the wait. A Pause then Resume in that
                    # time re-armed it, and this loop is the one to carry on.
                    if chat_id in self._armed_goals:
                        continue
                    return
                watch = _TurnWatch()
                async for event in self._goal_turn(
                    chat_id,
                    agent,
                    retry_prompt(record, failure.reason),
                    f"Goal · retrying after an error (attempt {attempt} of {RETRY_LIMIT})",
                    record=record,
                    step="retry",
                ):
                    watch.observe(event)
                    yield event
                used_tools, failure, stopped = watch.used_tools, watch.failure, watch.stopped
                continue

            # Work the turn started but did not wait for is still work. A
            # background shell holds the result the condition is usually about
            # -- `make test` detached is the common shape -- and judging before
            # it lands reads a transcript missing the very evidence the goal
            # names. The evaluator would answer `not_yet` on the absence of a
            # result that is seconds away, and that reason becomes the next
            # turn's instruction: the run talks itself in a circle around work
            # already in flight. Claude Code skips the evaluation for the same
            # reason. Deferring costs one turn; judging early costs the budget.
            if self._goal_background_running(chat_id):
                record = await self._goal_mark_waiting(chat_id, record)
                if record is None:
                    return
                if record.checkin_due(first_minutes=self._goal_checkin_minutes()):
                    async for event in self._goal_check_in(chat_id, record, agent):
                        yield event
                    return
                logger.info("goal.deferred_background", chat_id=chat_id)
                yield {
                    "type": "goal_deferred",
                    "chat_id": chat_id,
                    "reason": "background work is still running",
                    "rounds": record.rounds,
                    "max_rounds": record.max_rounds,
                    # The round that just ran, which is not judged yet.
                    "message": await self._goal_notice(
                        chat_id,
                        f"Round {record.rounds + 1} · Waiting for background work",
                        kind="goal_notice",
                        event="deferred",
                        round=record.rounds + 1,
                    ),
                }
                return

            evidence = await self._goal_evidence(chat_id)
            # Up to the side call's 20 s; a Stop in that time ends the run now.
            judged, verdict = await self._while_armed(
                chat_id,
                self.goal_evaluator.evaluate(
                    objective=record.objective, chat_id=chat_id, evidence=evidence
                ),
            )
            if not judged:
                if chat_id in self._armed_goals:
                    continue
                return
            outcome = advance(
                record,
                verdict,
                used_tools=used_tools,
                cumulative_tokens=await self._goal_tokens(chat_id),
            )
            try:
                stored = await self._goal_put(chat_id, outcome.record, record)
            except StaleGoalRevision:
                # Someone moved the goal while this round was judged: a pause,
                # an edit, a new goal. Read it again and act on that instead.
                continue
            if stored is None:
                return

            yield {
                "type": "goal_verdict",
                "chat_id": chat_id,
                "verdict": verdict.verdict.value,
                "reason": verdict.reason,
                "phase": outcome.record.phase.value,
                "rounds": outcome.record.rounds,
                "max_rounds": outcome.record.max_rounds,
                "note": outcome.note,
                # The line the transcript keeps between this round and the next.
                "message": await self._goal_notice(
                    chat_id,
                    _verdict_line(outcome.record, verdict, outcome.should_continue),
                    kind="goal_verdict",
                    round=outcome.record.rounds,
                    max_rounds=outcome.record.max_rounds,
                    verdict=verdict.verdict.value,
                    phase=outcome.record.phase.value,
                    reason=verdict.reason,
                    continuing=outcome.should_continue,
                ),
            }
            next_prompt = outcome.next_prompt
            if next_prompt is None:  # not outcome.should_continue
                self._disarm_goal(chat_id)
                return
            if chat_id not in self._armed_goals:
                return

            watch = _TurnWatch()
            async for event in self._goal_turn(
                chat_id,
                agent,
                next_prompt,
                outcome.summary or outcome.note,
                record=outcome.record,
                step=outcome.step,
                instruction=verdict.reason,
            ):
                watch.observe(event)
                yield event
            used_tools, failure, stopped = watch.used_tools, watch.failure, watch.stopped

    async def _goal_turn(
        self,
        chat_id: str,
        agent: Any,
        prompt: str,
        summary: str,
        *,
        record: GoalRecord,
        step: str,
        instruction: str | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        """One turn the loop starts: runtime context, not a user message.

        The prompt reaches the model as a ``<runtime_context kind="goal">``
        envelope and stays in its history; the transcript shows ``summary`` as
        a status line, and a client draws the round from the event's ``goal``
        (round, step, instruction). The event also rides on this turn's
        ``prompt_committed``, so a client already watching the stream can show
        it before the reply instead of only after a reload.
        """

        runtime_event = goal_runtime_event(
            summary, record=record, step=step, instruction=instruction
        )
        # `partial`, not a lambda: the prompt is bound here rather than read
        # when the turn starts, and no function is defined inside the loop for
        # it to close over.
        make_turn = partial(agent.run_turn, prompt=prompt, runtime_event=runtime_event)
        async for event in self._stream_agent_turn(chat_id, make_turn):
            if event.get("type") == "prompt_committed":
                event = {**event, "runtime_event": runtime_event}
            yield event

    async def _goal_put(
        self, chat_id: str, record: GoalRecord, based_on: GoalRecord
    ) -> GoalRecord | None:
        """The loop's checkpoint write. None when the run should end.

        A stale write raises: someone else moved the goal, and the caller reads
        it again. Any other failure is the store's, after a turn that already
        finished, so the goal stops rather than the stream failing over
        bookkeeping.
        """

        try:
            return await self.goal_store.put(
                chat_id, record, expect_revision=based_on.revision
            )
        except StaleGoalRevision:
            logger.info("goal.superseded", chat_id=chat_id)
            raise
        except Exception:  # a goal is never worth failing a turn for
            logger.warning("goal.store_write_failed", chat_id=chat_id, exc_info=True)
            self._disarm_goal(chat_id)
            return None

    async def _goal_notice(self, chat_id: str, content: str, **metadata: Any) -> dict[str, Any]:
        """A goal line in the transcript, saved for reload and returned for the live event.

        UI-only (``append_runtime_activity``): the model never sees it. Best
        effort -- a line that could not be saved still goes out live.
        """

        notice = goal_notice(content, **metadata)
        try:
            _owner, workspace_id = await self.store.get_chat_ownership(chat_id)
            await self.message_store.append_runtime_activity(
                workspace_id=workspace_id, chat_id=chat_id, record=notice
            )
        except Exception:  # a transcript line is never worth failing a run
            logger.warning("goal.notice_not_saved", chat_id=chat_id, exc_info=True)
        return notice

    def _arm_goal(self, chat_id: str) -> None:
        self._armed_goals.add(chat_id)
        # A fresh event per arming: one left set by an earlier disarm would end
        # the new run's first wait the moment it started.
        self._goal_disarmed[chat_id] = asyncio.Event()

    def _disarm_goal(self, chat_id: str) -> None:
        self._armed_goals.discard(chat_id)
        # A turn a Resume left owed belongs to that arming; a Pause, Clear or
        # close takes it back, and a later Resume owes its own.
        self._goal_turn_pending.discard(chat_id)
        event = self._goal_disarmed.pop(chat_id, None)
        if event is not None:
            event.set()

    async def _while_armed(self, chat_id: str, awaitable: Awaitable[Any]) -> tuple[bool, Any]:
        """``(True, result)``, or ``(False, None)`` if the goal is disarmed first.

        The loop's waits between turns -- the evaluator, a retry backoff -- are
        where a Stop finds no turn to cancel. This is what makes Stop end the
        run there too, instead of after the wait.
        """

        if chat_id not in self._armed_goals:
            if asyncio.iscoroutine(awaitable):
                awaitable.close()
            return False, None
        disarmed = self._goal_disarmed.setdefault(chat_id, asyncio.Event())
        work = asyncio.ensure_future(awaitable)
        stop = asyncio.ensure_future(disarmed.wait())
        try:
            await asyncio.wait({work, stop}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in (work, stop):
                if not task.done():
                    task.cancel()
            await asyncio.gather(work, stop, return_exceptions=True)
        if work.done() and not work.cancelled() and chat_id in self._armed_goals:
            return True, work.result()
        return False, None

    async def _pause_goal_quietly(self, chat_id: str) -> bool:
        """Pause an armed goal for a Stop. True when there was one to pause.

        Never raises: Stop must stop the turn whatever the goal's store does.
        """

        if chat_id not in self._armed_goals:
            return False
        try:
            await self.pause_goal(chat_id)
        except Exception:  # disarmed below either way
            logger.warning("goal.pause_on_stop_failed", chat_id=chat_id, exc_info=True)
        self._disarm_goal(chat_id)
        logger.info("goal.paused_by_stop", chat_id=chat_id)
        return True

    async def _goal_compaction_focus(self, chat_id: str) -> str | None:
        """The goal a compaction should keep in view, while a run is armed.

        Armed and not finished: the round turns, the handover turn at a budget
        (paused, still armed until it ends), and a manual compact between them.
        A goal nobody is running -- paused, restored from disk, finished --
        leaves the summary as it would be without one.
        """

        if chat_id not in self._armed_goals:
            return None
        record = await self.goal_store.get(chat_id)
        if record is None or record.phase.is_final:
            return None
        return goal_compaction_focus(record)

    async def _goal_model(self, chat_id: str) -> Any | None:
        """The chat's own model for the evaluation, or None if it has none.

        The store and the registry are read *before* the try, so a mistyped
        attribute is an AttributeError at the call rather than a swallowed
        "no model configured" -- which is exactly how an earlier version of
        this made every verdict "not_yet" without ever reaching a model.
        """

        store, registry = self.store, self.llm_registry
        try:
            return await model_for_chat(store, registry, chat_id)
        except Exception:  # a goal is never worth failing a turn for
            logger.warning("goal.model_unavailable", chat_id=chat_id, exc_info=True)
            return None

    async def set_goal(
        self,
        chat_id: str,
        objective: str,
        *,
        max_rounds: int | None = None,
        max_tokens: int | None = None,
    ) -> GoalRecord:
        """Set or replace the goal, and arm it.

        Called from a direct user action or owner-validated Manager delegation.
        A worker cannot set its own goal: one that chose its completion condition could authorize
        its own indefinite work, which is the single thing this must not allow.
        """

        if is_manager_chat_id(chat_id):
            raise ValueError("Space Assistant does not support goals; set a worker chat's goal instead.")
        chat = await self.store.get_chat_by_id(chat_id)
        preferences = normalize_composer_preferences(chat.metadata.get("composer_preferences"))
        if preferences.harness_id != "cairnly":
            raise ValueError("Goals are not supported by ACP chats; use a Cairnly chat instead")
        _validate_objective(objective)
        if max_rounds is not None and max_rounds < 1:
            raise ValueError("A goal needs at least one round.")
        if max_tokens is not None and max_tokens < 1:
            raise ValueError("A token budget has to be a positive number.")

        current = await self.goal_store.get(chat_id)
        # The flags win for this one goal; Settings says what a goal starts
        # with when they are absent (see `customization.goal_mode`).
        defaults = self._goal_defaults()
        record = GoalRecord.create(
            objective,
            max_rounds=max_rounds or defaults.max_rounds,
            tokens_at_start=await self._goal_tokens(chat_id),
            max_tokens=max_tokens if max_tokens is not None else defaults.max_tokens,
        )
        stored = await self.goal_store.put(
            chat_id,
            record,
            expect_revision=current.revision if current else None,
            replace=True,
        )
        self._arm_goal(chat_id)
        logger.info("goal.set", chat_id=chat_id, goal_id=stored.id)
        return stored

    async def get_goal(self, chat_id: str) -> GoalRecord | None:
        record = await self.goal_store.get(chat_id)
        await self._resume_goal_on_attach(chat_id, record)
        return record

    async def _resume_goal_on_attach(
        self, chat_id: str, record: GoalRecord | None
    ) -> None:
        """Start the next round of a goal the user has just reopened.

        ``GoalRecord.resumes_on_attach`` holds the rule; this is the part that
        needs the manager. Best effort and never raises: reading a goal must
        keep working even when the turn cannot be started -- and a busy or
        offline chat comes back False rather than raising, so the log reads
        that answer instead of claiming a pickup that never happened.
        """

        if record is None or chat_id in self._armed_goals or not record.resumes_on_attach:
            return
        self._arm_goal(chat_id)
        try:
            started = await self._start_goal_turn(chat_id, record)
        except Exception:  # noqa: BLE001 - a failed start must not fail the read
            logger.warning("goal.resume_on_attach_failed", chat_id=chat_id, exc_info=True)
            self._disarm_goal(chat_id)
        else:
            event = "resumed_on_attach" if started else "resume_on_attach_owed"
            logger.info(f"goal.{event}", chat_id=chat_id, rounds=record.rounds)

    async def update_goal(
        self,
        chat_id: str,
        goal_id: str,
        *,
        objective: str = _UNSET,
        max_rounds: int = _UNSET,
        max_tokens: int | None = _UNSET,
    ) -> GoalRecord | None:
        """Edit the goal in place: its condition, round cap or token budget.

        Only what is passed changes; ``max_tokens=None`` removes the budget.
        ``goal_id`` is the goal the user was looking at, so an edit cannot land
        on a goal set since. Phase, rounds, spend and the timer carry over, so
        a paused goal stays paused until Resume. A new condition clears the
        last verdict and the counters that judged the old one: that verdict
        answered a different question.

        None when there is no goal. ``GoalConflict`` when it is a different
        goal now, or finished.
        """

        if objective is not _UNSET:
            _validate_objective(objective)
        if max_rounds is not _UNSET and (max_rounds is None or max_rounds < 1):
            raise ValueError("A goal needs at least one round.")
        if max_tokens is not _UNSET and max_tokens is not None and max_tokens < 1:
            raise ValueError("A token budget has to be a positive number.")

        record = await self.goal_store.get(chat_id)
        if record is None:
            return None
        if record.id != goal_id:
            raise GoalConflict("This chat has a different goal now.")
        if record.phase.is_final:
            raise GoalConflict("A finished goal cannot be edited; set a new one with /goal.")

        changes: dict[str, Any] = {}
        if objective is not _UNSET and objective.strip() != record.objective:
            changes.update(
                objective=objective.strip(),
                last_verdict=None,
                no_progress_rounds=0,
                failed_evaluations=0,
                retries=0,
            )
        if max_rounds is not _UNSET and max_rounds != record.max_rounds:
            changes["max_rounds"] = max_rounds
        if max_tokens is not _UNSET and max_tokens != record.max_tokens:
            changes["max_tokens"] = max_tokens
        if not changes:
            return record
        updated = await self.goal_store.put(
            chat_id, record.next_revision(**changes), expect_revision=record.revision
        )
        logger.info("goal.updated", chat_id=chat_id, goal_id=goal_id, fields=sorted(changes))
        return updated

    async def pause_goal(self, chat_id: str) -> GoalRecord | None:
        self._disarm_goal(chat_id)
        # Retried on a stale write: the loop may checkpoint a round between
        # this read and this write, and a pause that lost that race would leave
        # the goal disarmed but still marked active.
        for _attempt in range(3):
            record = await self.goal_store.get(chat_id)
            if record is None or record.phase is not GoalPhase.ACTIVE:
                return record
            try:
                return await self.goal_store.put(
                    chat_id,
                    # The intent goes with the phase: a goal the user stopped
                    # must not start itself again when they reopen the chat.
                    record.next_revision(phase=GoalPhase.PAUSED, auto_resume=False),
                    expect_revision=record.revision,
                )
            except StaleGoalRevision:
                continue
        return await self.goal_store.get(chat_id)

    async def resume_goal(
        self, chat_id: str, *, max_tokens: int | None = None
    ) -> GoalRecord | None:
        """Re-arm the goal with a fresh budget, and start working on it.

        Resume is the play button: it starts a goal turn itself when the chat
        is idle, the way a finished background task wakes the agent. When a
        turn is already running, that turn's end carries the goal on instead.
        """

        # Validated before the store is read, the way `set_goal` does it: a
        # malformed argument is malformed whatever state the goal is in, and
        # checking after the early return meant resuming a chat with no goal
        # answered 200 to a request that could never have been honoured.
        if is_manager_chat_id(chat_id):
            raise ValueError("Space Assistant does not support goals; resume a worker chat's goal instead.")
        if max_tokens is not None and max_tokens < 1:
            raise ValueError("A token budget has to be a positive number.")
        record = await self.goal_store.get(chat_id)
        if record is None or record.phase.is_final:
            return record
        # Every counter that can stop the run is cleared, not just the phase.
        # The usual reason to resume is that the goal ran out of rounds, and
        # leaving `rounds` at the cap leaves `is_runnable` False -- the loop
        # would return immediately and the user would see a resume that did
        # nothing, with nothing to say why. Claude Code resets the turn count
        # on resume for the same reason. The objective and the history are
        # what carry over; the budget is what starts again.
        resumed = await self.goal_store.put(
            chat_id,
            record.next_revision(
                phase=GoalPhase.ACTIVE,
                # Pressing Resume is the user asking for the run back, so the
                # run comes back by itself after an interruption too.
                auto_resume=True,
                rounds=0,
                no_progress_rounds=0,
                failed_evaluations=0,
                retries=0,
                waiting_since=None,
                checkins=0,
                tokens_at_start=await self._goal_tokens(chat_id),
                evaluator_tokens=0,
                # The timer is part of the budget, so it restarts with the
                # rest. Claude Code resets it on resume for the same reason.
                started_at=datetime.now(UTC).isoformat(timespec="seconds"),
                # Resuming with a bigger budget is the one thing Codex cannot
                # do: a goal there that reaches `budget_limited` has no
                # user-facing way to raise its budget and carry on, so people
                # clear the goal and lose its history. Passing it here keeps
                # the record, the rounds and the verdicts.
                **({} if max_tokens is None else {"max_tokens": max_tokens}),
            ),
            expect_revision=record.revision,
        )
        self._arm_goal(chat_id)
        await self._start_goal_turn(chat_id, resumed)
        return resumed

    async def _start_goal_turn(self, chat_id: str, record: GoalRecord) -> bool:
        """Start a goal turn on an idle chat. False when one could not start.

        Best effort: a busy chat is fine (its running turn carries the armed
        goal on), and a server that cannot start a turn leaves the goal armed
        for the next message.
        """

        if self._start_runtime_turn is None:
            return False
        # Owed before it is asked for, so a stream ending mid-decision cannot
        # miss it: see `goal_turn_owed` / `claim_pending_goal_turn`.
        self._goal_turn_pending.add(chat_id)
        try:
            started = await self._start_runtime_turn(chat_id, *_resume_turn(record))
        except Exception:  # the resume itself has already landed
            logger.warning("goal.start_turn_failed", chat_id=chat_id, exc_info=True)
            started = False
        if started:
            self._goal_turn_pending.discard(chat_id)
        return started

    def goal_turn_owed(self, chat_id: str) -> bool:
        """Whether a Resume the chat was too busy to start still waits for it."""

        return chat_id in self._goal_turn_pending

    async def claim_pending_goal_turn(self, chat_id: str) -> tuple[str, dict[str, Any]] | None:
        """The goal turn to start now that the chat is idle, if one is owed.

        Taken once. Nothing is owed when the goal was paused, finished or
        cleared meanwhile, or when background work it waits on still runs
        (that work's wakeup carries the goal on). The arming is checked again
        after the store read, so a Pause that lands during it wins.
        """

        if is_manager_chat_id(chat_id):
            self._disarm_goal(chat_id)
            return None
        if chat_id not in self._goal_turn_pending:
            return None
        self._goal_turn_pending.discard(chat_id)
        arming = self._goal_disarmed.get(chat_id)
        if arming is None or chat_id not in self._armed_goals:
            return None
        if self._goal_background_running(chat_id):
            return None
        record = await self.goal_store.get(chat_id)
        if self._goal_disarmed.get(chat_id) is not arming or arming.is_set():
            return None
        if record is None or not record.is_runnable:
            return None
        return _resume_turn(record)

    @staticmethod
    def _goal_retry_wait(attempt: int) -> int:
        return retry_wait(attempt)

    def _goal_defaults(self) -> GoalModePreferences:
        return load_goal_mode_preferences(self.settings.resolved_data_dir)

    def _goal_checkin_minutes(self) -> int:
        return goal_checkin_minutes(self.settings.resolved_data_dir)


    async def _goal_mark_waiting(
        self, chat_id: str, record: GoalRecord
    ) -> GoalRecord | None:
        """Start the clock on a wait, or leave a running one alone.

        None when another writer moved the goal, which the caller treats the
        way every other stale write is treated: theirs wins.
        """

        if record.waiting_since:
            return record
        try:
            return await self._goal_put(
                chat_id,
                record.next_revision(
                    waiting_since=datetime.now(UTC).isoformat(timespec="seconds")
                ),
                record,
            )
        except StaleGoalRevision:
            return None

    async def _goal_check_in(
        self, chat_id: str, record: GoalRecord, agent: Any
    ) -> AsyncIterator[dict[str, Any]]:
        """Ask the agent to look at the work that has kept the goal waiting.

        Delivered at a turn end, which is where this loop already lives, so it
        needs no scheduler and cannot start a turn with nobody watching. The
        round is not evaluated: the work is still in flight, which is the whole
        reason for the deferral.
        """

        tasks = self._goal_running_tasks(chat_id)
        try:
            stored = await self._goal_put(
                chat_id, record.next_revision(checkins=record.checkins + 1), record
            )
        except StaleGoalRevision:
            return
        if stored is None:
            return
        record = stored
        logger.info("goal.check_in", chat_id=chat_id, number=record.checkins)
        yield {
            "type": "goal_check_in",
            "chat_id": chat_id,
            "number": record.checkins,
            "tasks": tasks,
            "note": (
                f"Background work has kept this goal waiting. Checking in "
                f"(#{record.checkins})."
            ),
        }
        async for event in self._goal_turn(
            chat_id,
            agent,
            checkin_prompt(record, tasks),
            f"Goal · checking on background work (#{record.checkins})",
            record=record,
            step="check_in",
        ):
            yield event

    def _goal_running_tasks(self, chat_id: str) -> str:
        """The work still running, for the check-in prompt. Best effort."""

        try:
            agent = self.chat_agents.get(chat_id)
            snapshots = agent.notification_task_snapshots() if agent else []
        except Exception:  # never fail a turn over a listing
            logger.debug("goal.task_listing_failed", chat_id=chat_id, exc_info=True)
            return TASKS_UNREADABLE
        return running_task_lines(snapshots)

    async def _goal_turn_failed(
        self, chat_id: str, record: GoalRecord, failure: TurnFailure
    ) -> AsyncIterator[dict[str, Any]]:
        """Act on a turn that failed, and say which way it went.

        Two outcomes, the split Claude Code makes. A failure the user has to
        fix clears the goal: nothing should stay armed against something only a
        person can resolve, and the alternative is a run that reports the same
        error every round until the cap. Anything else leaves the goal set and
        paused, so Resume carries it on.

        The round is not counted either way -- a turn that never reached the
        model did not spend a round, and counting it would let a flaky upstream
        eat the budget without doing any work.
        """

        self._disarm_goal(chat_id)
        if failure.clears:
            await self.goal_store.clear(chat_id)
            logger.info("goal.cleared_after_failure", chat_id=chat_id, reason=failure.reason)
            yield {
                "type": "goal_failed",
                "chat_id": chat_id,
                "action": failure.action.value,
                "reason": failure.reason,
                "note": (
                    f"Goal cleared after an unrecoverable error: {failure.reason}. "
                    "Fix the cause, then set the goal again with /goal <condition>."
                ),
                "message": await self._goal_notice(
                    chat_id,
                    f"Goal cleared: {failure.reason}",
                    kind="goal_notice",
                    event="failed",
                    action=failure.action.value,
                    reason=failure.reason,
                ),
            }
            return

        try:
            stored = await self._goal_put(
                chat_id, record.next_revision(phase=GoalPhase.PAUSED), record
            )
        except StaleGoalRevision:
            # Someone else moved the goal while the turn was failing. Theirs
            # wins, exactly as it does on the ordinary path.
            return
        if stored is None:
            return
        logger.info("goal.paused_after_failure", chat_id=chat_id, reason=failure.reason)
        yield {
            "type": "goal_failed",
            "chat_id": chat_id,
            "action": failure.action.value,
            "reason": failure.reason,
            "note": (
                f"Goal paused: {failure.reason}. The goal is still set -- press "
                "Resume to carry on."
            ),
            "message": await self._goal_notice(
                chat_id,
                f"Goal paused: {failure.reason}",
                kind="goal_notice",
                event="failed",
                action=failure.action.value,
                reason=failure.reason,
            ),
        }

    async def _goal_tokens(self, chat_id: str) -> int:
        """The chat's cumulative token total, or 0 when it cannot be read.

        Zero is the safe failure: spend is measured against a baseline, so an
        unreadable total reports no spend rather than a spend large enough to
        trip a budget and stop a healthy run.
        """

        try:
            _owner, workspace_id = await self.store.get_chat_ownership(chat_id)
            meta = await asyncio.to_thread(
                self.chat_meta_store.load, workspace_id=workspace_id, chat_id=chat_id
            )
            return int(meta.cumulative_usage.total_tokens)
        except Exception:  # never fail a turn over a counter
            logger.debug("goal.tokens_unavailable", chat_id=chat_id, exc_info=True)
            return 0

    def _goal_background_running(self, chat_id: str) -> bool:
        """Whether this chat still has work in flight the round should wait for.

        Two kinds, which is what Claude Code waits on as well: a detached
        shell, and a subagent task. Either one holds the result the condition
        is usually about.

        Best effort and fail-open: an agent that has gone away reports nothing
        and the round proceeds. Deferring forever because a count could not be
        read would be the worse failure -- the goal would simply stop, with no
        verdict and no reason.
        """

        try:
            agent = self.chat_agents.get(chat_id)
        except Exception:  # a status poll never fails a turn
            return False
        if agent is None:
            return False
        for counter in ("running_background_count", "running_subagent_count"):
            try:
                if getattr(agent, counter)() > 0:
                    return True
            except Exception:
                logger.debug("goal.count_failed", chat_id=chat_id, counter=counter, exc_info=True)
        return False

    async def goal_status_payload(self, record: GoalRecord, chat_id: str) -> dict[str, Any]:
        """The record plus the facts it cannot hold; see `goal.status`."""

        armed = chat_id in self._armed_goals
        return status_payload(
            record,
            tokens_now=await self._goal_tokens(chat_id),
            armed=armed,
            waiting_on_work=(
                armed and record.is_runnable and self._goal_background_running(chat_id)
            ),
        )

    async def clear_goal(self, chat_id: str) -> None:
        self._disarm_goal(chat_id)
        await self.goal_store.clear(chat_id)

    async def start_model_recovery(
        self, resume: Callable[[RecoveryCheckpoint], Awaitable[None]], *,
        waiting: Callable[[RecoveryCheckpoint], Awaitable[None]] | None = None,
    ) -> None:
        self.model_recovery = RecoveryCoordinator(
            self.recovery_store, resume=resume, validate=self.validate_model_recovery,
            can_run=lambda: not self.holding_new_turns,
            waiting=waiting,
        )
        self.recovery_owner = self.model_recovery.owner
        await self.model_recovery.start()

    def wake_model_recovery(self) -> None:
        if self.model_recovery is not None:
            self.model_recovery.wake()

    async def wait_for_model_connection(self, timeout: float) -> None:
        if self.model_recovery is not None:
            await self.model_recovery.wait_for_network_change(timeout)
        else:
            await asyncio.sleep(timeout)

    async def validate_model_recovery(self, record: RecoveryCheckpoint) -> bool:
        if record.payload.get("gateway_backed") is not True:
            fingerprint = record.payload.get("custom_recovery_fingerprint")
            if not isinstance(fingerprint, str) or not fingerprint or record.state == "switching_model":
                return False
            if fingerprint != await self.llm_registry.custom_recovery_fingerprint(record.llm_id):
                return False
        try:
            chat = await self.chat_service.get_chat(record.chat_id, record.payload["user_id"])
            workspace_id = await self.chat_repository.get_chat_workspace_id(record.chat_id)
        except KeyError:
            return False
        if chat is None or chat.status != 'active' or workspace_id != record.workspace_id:
            return False
        if await workspace_archived(self, record.payload["user_id"], workspace_id):
            return False
        if is_manager_chat_id(record.chat_id):
            source = await self.message_store.read_active_message_line(
                workspace_id=workspace_id, chat_id=record.chat_id,
                message_id=record.user_message_id,
            )
            if _is_runtime_turn_source(source):
                return False
        if record.history_revision != await conversation_revision(
            self.message_store, record.workspace_id, record.chat_id, like=record.history_revision,
        ):
            return False
        prefs = normalize_composer_preferences((chat.metadata or {}).get('composer_preferences'))
        if record.state == "switching_model":
            return prefs in (
                normalize_composer_preferences(record.payload['composer_preferences']),
                normalize_composer_preferences(record.payload['fallback_source_preferences']),
            )
        expected = record.payload.get('composer_preferences')
        if expected is not None and prefs.model_dump(mode='json') != expected:
            return False
        return record.history_revision == await conversation_revision(
            self.message_store, record.workspace_id, record.chat_id, like=record.history_revision,
        )

    async def resume_model_request(self, record: RecoveryCheckpoint) -> AsyncGenerator[dict[str, Any], None]:
        if self.holding_new_turns:
            raise RecoveryDeferred('Runtime is temporarily holding new turns')
        async with self._reserve_chat_turn(record.chat_id), self._resume_manager_scope(
            record.chat_id, user_message_id=record.user_message_id,
            read_only=record.manager_observation_only,
        ):
            if record.state == "switching_model" and not await persist_fallback_selection(self.chat_service, record, registry=self.llm_registry, store=self.recovery_store):
                raise ValueError('Conversation changed before model fallback')
            agent = await self._get_or_build_agent(record.chat_id)
            if record.state == "switching_model":
                agent.invalidate()
            async for event in self._stream_agent_turn(
                record.chat_id, lambda: agent.run_turn(prompt=None, resume_model_request=record),
            ):
                yield event

    def locate_pending_approval(self, request_id: str) -> str | None:
        """Resolve which chat holds a suspended approval for ``request_id`` (or
        ``None``). Used on reconnect when the socket has no sid→chat mapping."""
        found = self.message_store.find_pending_approval(request_id)
        return found[1] if found else None

    async def resume_pending_approval(
        self, chat_id: str, response: ApprovalResponseMessage
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Resume a turn suspended at approval before a restart, streaming its
        events like a normal turn. Yields nothing if there is no matching
        checkpoint (the caller then falls back to the unknown-request path)."""
        if self.holding_new_turns:
            raise RuntimeError(
                "New turns are held while offline or the session is unavailable; "
                "they resume on reconnect."
            )
        async with self._admit_chat_turn(chat_id), self._reserve_chat_turn(chat_id), self._resume_manager_scope(
            chat_id, approval_request_id=response.request_id,
        ):
            agent = await self._get_or_build_agent(chat_id)
            async for event in self._stream_agent_turn(chat_id, lambda: agent.resume_turn(response)):
                yield event

    async def resume_pending_elicitation(
        self,
        chat_id: str,
        request: ElicitationRequest,
        response: ElicitationResponse,
        *,
        user_message_id: str,
        mode: str = "append",
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Replay a turn whose MCP elicitation coroutine died on restart."""
        if self.holding_new_turns:
            raise RuntimeError(
                "New turns are held while offline or the session is unavailable; "
                "they resume on reconnect."
            )
        async with self._reserve_chat_turn(chat_id), self._resume_manager_scope(
            chat_id, user_message_id=user_message_id,
        ):
            agent = await self._get_or_build_agent(chat_id)
            async for event in self._stream_agent_turn(
                chat_id,
                lambda: agent.resume_elicitation_turn(
                    request,
                    response,
                    user_message_id=user_message_id,
                    mode=mode,
                ),
            ):
                yield event

    async def _stream_agent_turn(
        self,
        chat_id: str,
        make_turn: Callable[[], AsyncGenerator[dict[str, Any], None]],
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Shared per-turn data plane for prompt runs and approval resumes.

        Binds the per-turn ChatStream + elicitation emitter + usage subscriber,
        then drains ``make_turn()`` (the agent-turn generator) through the single
        Socket.IO output path."""
        # Single per-turn data plane: the turn (the producer) and every
        # capability emitter publish into ONE per-turn ChatStream, drained by a
        # single Socket.IO output path. The stream is bound to a contextvar
        # (turn_context) so capability emit helpers reach it without coupling.
        turn_stream = ChatStream(chat_id=chat_id, maxsize=256)
        stream_token = bind_turn_stream(turn_stream)

        # Elicitation is an SDK-owned emitter (cairnly_sdk.mcp); bridge it into the
        # same per-turn stream.
        async def _emit_elicitation(request: ElicitationRequest) -> None:
            if self.settings.non_interactive:
                raise RuntimeError(
                    "Cairnly SDK sessions are non-interactive; elicitation requests are not supported."
                )
            from local_runtime.harness.capabilities.subagent.approval import (
                is_subagent_command_approval,
            )
            from local_runtime.harness.capabilities.subagent.events import (
                _current_subagent_handle,
                _current_subagent_task_id,
            )

            payload = request.model_dump(mode="json")
            if _current_subagent_task_id.get() is not None and is_subagent_command_approval(request):
                payload["runtime_source"] = "subagent"
                self._task_elicitations.setdefault(chat_id, {})[request.elicitation_id] = payload
            child = _current_subagent_handle.get()
            if child is not None:
                child.pending_elicitation = payload
            if turn_stream._closed and child is not None and getattr(child, "detached", False):
                if self._emit_stream_event is None:
                    raise RuntimeError("No client transport is available for the subagent approval.")
                # A detached child belongs to no turn. Publish its request only
                # as chat task state: as a stream event, a later turn's session
                # would adopt it as that turn's pending interaction.
                await self._broadcast_task_state(chat_id)
            else:
                await turn_stream.publish(from_wire({"type": "elicitation_request", **payload}))

        elicit_token = set_current_elicitation_emitter(_emit_elicitation)

        # Segment-context bookkeeping for context_usage events lives in a
        # best-effort UsageSubscriber on the stream (zero-suppression preserved).
        async def _existing_tokens() -> int:
            try:
                existing = await self.message_store.latest_segment_context_info(chat_id=chat_id)
                return int((existing or {}).get("tokens") or 0)
            except Exception:
                return 0

        async def _update_segment(payload: dict[str, Any]) -> None:
            tokens = coerce_tokens(payload)
            if tokens is None:
                return
            try:
                await self.message_store.update_latest_segment_context(
                    chat_id=chat_id,
                    tokens=tokens,
                    context_window=payload.get("context_window"),
                    llm_id=payload.get("llm_id")
                    if isinstance(payload.get("llm_id"), str)
                    else None,
                    harness_mode=payload.get("harness_mode")
                    if isinstance(payload.get("harness_mode"), str)
                    else None,
                    source=str(payload.get("source") or "context_usage"),
                )
            except Exception:
                logger.warning(
                    "Failed to update segment context from context_usage",
                    chat_id=chat_id,
                    exc_info=True,
                )

        usage_subscriber = UsageSubscriber(existing_tokens=_existing_tokens, update=_update_segment)

        def _setup(stream: ChatStream) -> None:
            stream.subscribe(usage_subscriber, strategy=DropOldest(), maxsize=1024)

        try:
            async for event in stream_as_generator(
                make_turn(),
                chat_id=chat_id,
                stream=turn_stream,
                setup_subscribers=_setup,
                coalesce=False,
            ):
                yield event
        finally:
            reset_turn_stream(stream_token)
            reset_current_elicitation_emitter(elicit_token)

    async def _get_or_build_agent(self, chat_id: str) -> ChatAgent:
        from local_runtime.acp.factory import get_or_build_chat_agent

        return await get_or_build_chat_agent(self, chat_id)

    def _chat_services(self, **chat_resources: Any) -> ChatServices:
        """What a chat agent is built with, read from this manager now.

        Read per agent rather than once: model recovery takes over
        ``recovery_owner`` after startup. ``chat_resources`` are what an
        interactive chat holds beyond the shared stores.
        """
        return ChatServices(
            chat_store=self.store,
            chat_service=self.chat_service,
            workspace_store=self.workspace_store,
            workspace_registry=self.workspace_registry,
            message_store=self.message_store,
            chat_meta_store=self.chat_meta_store,
            auth=self.auth,
            settings=self.settings,
            gateway_url=self.settings.api_gateway_url,
            session_factory=self.session_factory,
            lifecycle_publisher=self._lifecycle_publisher,
            lifecycle_snapshot_reader=self._lifecycle_snapshot_reader,
            defaults_mcp=(self.global_mcp.defaults if self.global_mcp is not None else None),
            scratchpad=self.scratchpad,
            plugins=self.plugins,
            **chat_resources,
        )

    async def run_chat_metadata_operation(
        self, chat_id: str, operation: Callable[[], Awaitable[Any]],
    ) -> Any:
        return await session_admission.run_chat_metadata_operation(self, chat_id, operation)

    def is_chat_turn_active(self, chat_id: str) -> bool:
        admission = self._chat_admissions.get(chat_id)
        return admission is not None and admission.active_turns > 0

    async def try_run_chat_idle_operation[T](
        self, chat_id: str, operation: Callable[[], Awaitable[T]],
    ) -> tuple[bool, T | None]:
        return await session_admission.try_run_chat_idle_operation(self, chat_id, operation)

    def serialize_chat_handoff(self, chat_id: str) -> AbstractAsyncContextManager[None]:
        return session_admission.serialize_chat_handoff(self, chat_id)

    def _admit_chat_turn(self, chat_id: str) -> AbstractAsyncContextManager[None]:
        return session_admission._admit_chat_turn(self, chat_id)

    def _retain_chat_admission(self, chat_id: str) -> _ChatAdmission:
        return session_admission._retain_chat_admission(self, chat_id)

    def _release_chat_admission(self, chat_id: str, admission: _ChatAdmission) -> None:
        session_admission._release_chat_admission(self, chat_id, admission)

    async def request_stop(self, chat_id: str, *, by_user: bool = True) -> bool:
        """Stop the chat's turn; ``by_user=False`` when the app stops it itself.

        A running goal pauses first, so the loop takes no further turn after
        the one being stopped, and a Stop between turns -- while a round is
        judged or a retry waits -- still ends the run.
        """
        paused_goal = await self._pause_goal_quietly(chat_id)
        record = await self.recovery_store.get(chat_id)
        cancelled_recovery = False
        if record is not None and record.state not in {'completed', 'cancelled', 'failed', 'superseded'}:
            cancelled_recovery = await self.recovery_store.update(
                chat_id, record.request_id, state='cancelled',
            ) is not None
        agent = self.chat_agents.get(chat_id)
        if agent is None:
            return cancelled_recovery or paused_goal
        return await agent.request_stop(by_user=by_user) or cancelled_recovery or paused_goal

    def warm_workspace_soon(self, workspace_id: str) -> None:
        """Start connecting a workspace's MCP servers in the background.

        Cold start is dominated by workspace MCP connect + tool discovery, and
        today that only happens once the user's first message arrives — so the
        first turn eats seconds of dead air before the model is even called.
        Opening a chat is a strong signal the user is about to send one, so we
        pay that cost while they are still typing.

        Fire-and-forget on purpose: the caller (an HTTP handler) must not block
        on it, and a warm failure must stay invisible — the real turn rebuilds
        and surfaces errors through the normal path. Safe to call repeatedly:
        ``WorkspaceRegistry.get_or_create`` is lock-guarded and returns the
        cached workspace, so a racing first turn just awaits the same build.
        """
        if self.holding_new_turns:
            return  # offline / session lost — don't spin up MCP servers
        task = asyncio.create_task(self._warm_workspace(workspace_id))
        self._warm_tasks.add(task)
        task.add_done_callback(self._warm_tasks.discard)

    async def _warm_workspace(self, workspace_id: str) -> None:
        try:
            row = await self.workspace_store.get_required(workspace_id)
            if row.workspace_key == "cairnly-internal:manager":
                return
            # Same arguments the real build uses (ChatRuntimeBuilder.build), so
            # this populates the very entry the first turn will look up rather
            # than a divergent one.
            await self.workspace_registry.get_or_create(
                workspace_id=workspace_id,
                workspace_root=Path(row.workspace_root),
                gateway_url=self.settings.api_gateway_url,
                mcp_config_path=(Path(row.mcp_config_path) if row.mcp_config_path else None),
                user_data_dir=self.chat_meta_store.data_root,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug(
                "Workspace warm-up failed (first turn will retry)",
                workspace_id=workspace_id,
                error=str(exc),
            )

    def invalidate_workspace(self, workspace_id: str) -> int:
        """Mark every live chat agent bound to ``workspace_id`` stale so the
        next turn rebuilds with fresh config/skills/MCP. Returns the count
        invalidated."""
        count = 0
        for chat_id in self.chat_agents.active_chat_ids():
            agent = self.chat_agents.get(chat_id)
            if agent is not None and agent.workspace_id == workspace_id:
                agent.invalidate()
                count += 1
        return count

    def has_streaming_agents(self) -> bool:
        """True while any live chat agent is actively running a turn — the
        global MCP health sweep's quiet-guard (don't ping-probe servers whose
        transports may be mid-tool-call)."""
        return self.active_turn_count() > 0

    def active_turn_count(self) -> int:
        """Number of live agents currently executing a chat turn."""
        count = 0
        for chat_id in self.chat_agents.active_chat_ids():
            agent = self.chat_agents.get(chat_id)
            if agent is not None and agent.state == ChatLifecycleState.STREAMING:
                count += 1
        return count

    def running_background_task_count(self) -> int:
        """Number of live ``run_in_background`` tool processes still running."""
        count = 0
        for chat_id in self.chat_agents.active_chat_ids():
            agent = self.chat_agents.get(chat_id)
            if agent is not None and hasattr(agent, "running_background_count"):
                count += int(agent.running_background_count())
        return count

    def waiting_for_input_count(self) -> int:
        """Number of live turns parked until the user responds."""
        count = 0
        for chat_id in self.chat_agents.active_chat_ids():
            agent = self.chat_agents.get(chat_id)
            if agent is not None and agent.state == ChatLifecycleState.WAITING_FOR_APPROVAL:
                count += 1
        return count

    async def activity_chat_items(self) -> tuple[list[dict[str, str | None]], list[dict[str, str | None]]]:
        """User-facing running and waiting chat rows for host surfaces."""
        running: list[dict[str, str | None]] = []
        waiting: list[dict[str, str | None]] = []
        for chat_id in self.chat_agents.active_chat_ids():
            agent = self.chat_agents.get(chat_id)
            if agent is None:
                continue
            is_waiting = agent.state == ChatLifecycleState.WAITING_FOR_APPROVAL
            background_count = (
                int(agent.running_background_count())
                if hasattr(agent, "running_background_count")
                else 0
            )
            is_running = agent.state == ChatLifecycleState.STREAMING or background_count > 0
            if not is_running and not is_waiting:
                continue

            title: str | None = None
            try:
                chat = await self.store.get_chat_by_id(chat_id)
                title = chat.title
            except Exception:
                # Authenticated activity reporting must remain available when a
                # chat row is concurrently deleted or metadata is unavailable.
                # Keep these lookups out of the public /health liveness probe.
                pass
            item = {
                "chat_id": chat_id,
                "workspace_id": agent.workspace_id,
                "title": title,
            }
            if is_running:
                running.append(item)
            if is_waiting:
                waiting.append(item)
        return running, waiting

    def invalidate_all_agents(self) -> int:
        """Mark every live chat agent stale so the next turn rebuilds.

        Used when process-level host capabilities change, such as attaching a
        desktop-owned hidden MCP server to an already-running dev runtime.
        """
        count = 0
        for chat_id in self.chat_agents.active_chat_ids():
            agent = self.chat_agents.get(chat_id)
            if agent is not None:
                agent.invalidate()
                count += 1
        return count

    def invalidate_agents_using_llm(self, llm_id: str) -> int:
        """Mark stale only the live agents built against ``llm_id``.

        An agent holds the model client/profile of its own LLM (the subagent
        reuses it), so editing one model's settings leaves chats on every other
        model untouched. The auto-review model is the exception: it is built
        into every agent's capability stack, so editing it invalidates all.
        """
        if llm_id == (self.settings.auto_review_llm_id or None):
            return self.invalidate_all_agents()
        count = 0
        for chat_id in self.chat_agents.active_chat_ids():
            agent = self.chat_agents.get(chat_id)
            if agent is not None and agent.uses_llm(llm_id):
                agent.invalidate()
                count += 1
        return count

    # ── pause / hold surface (commanded by Network & Auth sagas) ──────────
    @property
    def holding_new_turns(self) -> bool:
        """Whether new turns are currently held (e.g. offline / session lost)."""
        return bool(self._turn_holds)

    async def pause_active_turns(self) -> int:
        return await session_admission.pause_active_turns(self)

    async def drain_active_turns(
        self, *, timeout: float = 5.0, preserve_chat_ids: set[str] | None = None,
    ) -> int:
        return await session_admission.drain_active_turns(self, timeout=timeout, preserve_chat_ids=preserve_chat_ids)

    def hold_new_turns(self, *, reason: str = "manual") -> None:
        """Reject new turns until every owner has released its own hold."""
        self._turn_holds.add(reason)
        self._turns_resumed.clear()

    def release_new_turns(self, *, reason: str = "manual") -> None:
        self._turn_holds.discard(reason)
        if not self.holding_new_turns:
            self._turns_resumed.set()

    async def wait_for_new_turns(self) -> None:
        """Park an admitted queue drain until all hold owners release it."""
        while self.holding_new_turns:
            await self._turns_resumed.wait()

    async def resume(self, *, reason: str = "manual") -> None:
        """Release one hold; new prompts still wait for any other owners."""
        self.release_new_turns(reason=reason)
        self.wake_model_recovery()

    def lifecycle_snapshot(self, chat_id: str) -> ChatLifecycleSnapshot:
        agent = self.chat_agents.get(chat_id)
        if agent is not None:
            return agent.lifecycle_snapshot
        latest = self._lifecycle_snapshot_reader.latest_snapshot(chat_id)
        if latest is not None:
            return latest
        now = datetime.now(UTC)
        return ChatLifecycleSnapshot(
            chat_id=chat_id,
            state=ChatLifecycleState.UNBUILT,
            sequence=0,
            updated_at=now.isoformat(),
        )

    async def _workspace_root_for(self, chat_id: str) -> Path | None:
        """Where this chat's project lives, for finding its hooks.

        Memoised: this is on the path of every prompt, and a chat does not
        change workspace. Without the cache each turn would pay two SQLite
        reads to answer a question whose answer cannot have moved.
        """

        if chat_id in self._hook_roots:
            return self._hook_roots[chat_id]
        root: Path | None = None
        try:
            # get_chat_ownership, not get_chat_by_id: the Chat domain object
            # carries no workspace, and reaching for one there fails silently.
            _user_id, workspace_id = await self.store.get_chat_ownership(chat_id)
            row = await self.workspace_store.get_required(workspace_id)
            raw = getattr(row, "workspace_root", None)
            root = Path(raw) if raw else None
        except Exception:  # hooks must not break a turn
            logger.debug("hooks.workspace_lookup_failed", chat_id=chat_id, exc_info=True)
            # Memoised on this path too, or the cache above stops working for
            # exactly the chats that are already failing: a lookup that raises
            # once would raise on every prompt, re-paying both reads each turn
            # to re-learn that hooks cannot be found.
            self._hook_roots[chat_id] = None
            return None
        self._hook_roots[chat_id] = root
        return root

    async def _run_user_prompt_submit_hooks(
        self, chat_id: str, prompt: str | None
    ) -> str | None:
        """Let the user see a prompt before the agent does.

        A hook may refuse the turn outright, or hand back text that is put in
        front of the prompt -- the point of the event is to let someone attach
        standing context (a ticket number, a house rule) without retyping it.
        """

        if prompt is None:
            return prompt
        try:
            return await self._apply_user_prompt_submit_hooks(chat_id, prompt)
        except _HookRefusal as refusal:
            # Deliberate: a hook said no. Raised as the same RuntimeError the
            # hold gate above uses, so the turn never starts and the user is
            # told why.
            raise RuntimeError(str(refusal)) from None
        except Exception:  # our fault must not cost them a turn
            logger.warning("hooks.prompt_layer_failed", chat_id=chat_id, exc_info=True)
            return prompt

    async def _apply_user_prompt_submit_hooks(
        self, chat_id: str, prompt: str
    ) -> str | None:
        root = await self._workspace_root_for(chat_id)
        definitions = hooks_for(load_hooks(root), HookEvent.USER_PROMPT_SUBMIT)
        if not definitions:
            return prompt

        results = await run_hooks(
            definitions,
            payload_for(
                HookEvent.USER_PROMPT_SUBMIT,
                session_id=chat_id,
                cwd=str(root or Path.cwd()),
                extra={"prompt": prompt},
            ),
            cwd=root,
        )
        for message in results.errors:
            logger.warning("hooks.user_prompt_error", chat_id=chat_id, error=message)
        if results.blocked:
            raise _HookRefusal(results.block_reason or "A hook blocked this prompt.")

        context = results.additional_context
        if context:
            return f"<hook-context>\n{context}\n</hook-context>\n\n{prompt}"
        return prompt

    async def _run_session_end_hooks(self, chat_id: str) -> None:
        """Best effort, and never in the way of teardown."""

        try:
            root = await self._workspace_root_for(chat_id)
            # SessionEnd matches on why the chat ended, the way the other
            # events match on a tool name.
            reason = "close"
            definitions = hooks_for(
                load_hooks(root), HookEvent.SESSION_END, subject=reason
            )
            if not definitions:
                return
            results = await run_hooks(
                definitions,
                payload_for(
                    HookEvent.SESSION_END,
                    session_id=chat_id,
                    cwd=str(root or Path.cwd()),
                    extra={"reason": reason},
                ),
                cwd=root,
                # A closing chat shares one budget: nobody is reading the
                # result, so a slow hook here is only a stall.
                budget_seconds=max(
                    SESSION_END_BUDGET_SECONDS,
                    min(
                        max((d.timeout_seconds for d in definitions), default=0.0),
                        SESSION_END_MAX_BUDGET_SECONDS,
                    ),
                ),
            )
            for message in results.errors:
                logger.warning("hooks.session_end_error", chat_id=chat_id, error=message)
        except Exception:  # closing must still happen
            logger.warning("hooks.session_end_failed", chat_id=chat_id, exc_info=True)

    async def close_chat(self, chat_id: str) -> None:
        # Before the agent goes: a SessionEnd hook that wants to read state
        # should still find it there.
        await self._run_session_end_hooks(chat_id)
        self._hook_roots.pop(chat_id, None)
        # Nothing may run for a chat that is gone.
        self._disarm_goal(chat_id)
        await self.chat_agents.close(chat_id)

    def _workspace_agents(self, workspace_id: str) -> list[Any]:
        return session_admission._workspace_agents(self, workspace_id)

    def active_agents(self, workspace_id: str) -> list[tuple[Any, asyncio.Task[Any]]]:
        return session_admission.active_agents(self, workspace_id)

    async def require_idle_workspace(self, workspace_id: str, *, user_id: str) -> None:
        await session_admission.require_idle_workspace(self, workspace_id, user_id=user_id)

    async def quiesce_workspace(
        self, workspace_id: str, *, force: bool = False, timeout: float = 5.0,
        user_id: str | None = None, lifecycle_lock_held: bool = False,
    ) -> int:
        return await session_admission.quiesce_workspace(
            self, workspace_id, force=force, timeout=timeout, user_id=user_id,
            lifecycle_lock_held=lifecycle_lock_held,
        )

    async def _workspace_live_owners(
        self, workspace_id: str, *, ignoring: set[str] | frozenset[str] = frozenset(),
    ) -> set[str | None]:
        return await session_admission._workspace_live_owners(self, workspace_id, ignoring=ignoring)

    # ── background-task count broadcasting ───────────────────────────────

    async def start_background_task_poll(self, interval_seconds: float = 3.0) -> None:
        """Poll live agents' running background-task counts, emit on change."""
        self._task_loop = asyncio.get_running_loop()
        if self._bg_count_poll is None or not self._bg_count_poll.is_running:
            self._bg_count_poll = PeriodicTask(
                name="background-task-count-poll",
                interval_seconds=interval_seconds,
                tick=self._poll_background_counts,
            )
        self._bg_count_poll.start()

    async def stop_background_task_poll(self) -> None:
        self._task_loop = None
        if self._bg_count_poll is not None:
            await self._bg_count_poll.stop()
        refreshes = list(self._task_refresh_tasks)
        for task in refreshes:
            task.cancel()
        await asyncio.gather(*refreshes, return_exceptions=True)

    def notify_task_change(self, chat_id: str | None = None) -> None:
        """A task in ``chat_id`` started or ended: refresh its task state now.

        Task sources push this instead of waiting for the next poll, so the
        Tasks panel and task notifications follow an exit immediately. Only
        that chat is refreshed, and changes that arrive together share one
        refresh. Without a chat, the next full poll runs at once. The periodic
        poll remains the fallback for changes nothing reports (output growth, a
        subagent's question). Safe from any thread.
        """
        if chat_id is None:
            if self._bg_count_poll is not None:
                self._bg_count_poll.poke()
            return
        loop = self._task_loop
        if loop is None or loop.is_closed():
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            self._schedule_chat_refresh(chat_id)
            return
        try:
            loop.call_soon_threadsafe(self._schedule_chat_refresh, chat_id)
        except RuntimeError:  # pragma: no cover - loop closed concurrently
            pass

    def _schedule_chat_refresh(self, chat_id: str) -> None:
        if chat_id in self._pending_task_refreshes:
            return
        self._pending_task_refreshes.add(chat_id)
        task = asyncio.get_running_loop().create_task(self._refresh_chat_soon(chat_id))
        self._task_refresh_tasks.add(task)
        task.add_done_callback(self._task_refresh_tasks.discard)

    async def _refresh_chat_soon(self, chat_id: str) -> None:
        try:
            # One refresh at a time: a pushed refresh and the poll never overlap.
            async with self._task_refresh_lock:
                # A change during this refresh schedules another one.
                self._pending_task_refreshes.discard(chat_id)
                agent = self.chat_agents.get(chat_id)
                if agent is not None:
                    await self._refresh_chat_tasks(chat_id, agent)
        except Exception:
            logger.warning("Task state refresh failed", chat_id=chat_id, exc_info=True)

    def _watch_child_completion(self, chat_id: str, managers: Sequence[Any]) -> None:
        """Report each subagent task's end as soon as it happens."""
        for manager in managers:
            for task in list(getattr(manager, "tasks", {}).values()):
                if isinstance(task, asyncio.Future) and task not in self._hooked_child_tasks:
                    self._hooked_child_tasks.add(task)
                    task.add_done_callback(lambda _task: self.notify_task_change(chat_id))

    async def _refresh_chat_tasks(self, chat_id: str, agent: Any) -> None:
        """Observe and broadcast one chat's task state if it changed."""
        listener = getattr(self, "task_listener", None)
        # One snapshot of each kind serves the listener and the broadcast
        # alike; child snapshots embed bounded activity text.
        shells = agent.background_task_snapshots()
        managers = tuple(getattr(agent, "task_managers", lambda: ())())
        self._watch_child_completion(chat_id, managers)
        child_snapshots = self._subagent_snapshots_of(managers)
        if listener is not None and listener.has_listeners(chat_id):
            await listener.observe(
                chat_id, getattr(agent, "_backend", None), shells + child_snapshots
            )
        tasks = self._tasks_with_started_at(chat_id, shells)
        monitors = self.task_monitors_for_chat(chat_id)
        children = self._public_snapshots(child_snapshots)
        elicitations = self.task_elicitations_for_chat(chat_id)
        recorder = getattr(self, "_task_recorder", None)
        if recorder is not None:
            await recorder.observe(chat_id, tasks, children, monitors)
        sig = self._background_task_signature(tasks, monitors, children, elicitations)
        if self._emit_stream_event is not None and self._last_bg_sigs.get(chat_id) != sig:
            self._last_bg_sigs[chat_id] = sig
            await self._emit_stream_event(
                chat_id, "background_tasks", {
                    "tasks": tasks, "monitors": monitors,
                    "subagent_tasks": self._with_new_activity_only(chat_id, children),
                    "task_elicitations": elicitations,
                    "interrupted_tasks": self.interrupted_tasks_for_chat(chat_id),
                }
            )

    async def _poll_background_counts(self) -> None:
        seen: set[str] = set()
        listener = getattr(self, "task_listener", None)
        async with self._task_refresh_lock:
            for chat_id in self.chat_agents.active_chat_ids():
                agent = self.chat_agents.get(chat_id)
                if agent is None:
                    continue
                seen.add(chat_id)
                await self._refresh_chat_tasks(chat_id, agent)
            recorder = getattr(self, "_task_recorder", None)
            if recorder is not None:
                await recorder.forget_missing(seen)
        if listener is not None:
            listener.forget_missing(seen)
        # Forget evicted/closed chats so their cache can't go stale (a fresh
        # agent for the same chat re-emits from a clean slate).
        for chat_id in list(self._sent_activity):
            if chat_id not in seen:
                del self._sent_activity[chat_id]
        for chat_id in list(self._last_bg_sigs):
            if chat_id not in seen:
                del self._last_bg_sigs[chat_id]
                self._bg_started_at = {
                    k: v for k, v in self._bg_started_at.items() if not k.startswith(f"{chat_id}:")
                }
                self._bg_ended_at = {
                    k: v for k, v in self._bg_ended_at.items() if not k.startswith(f"{chat_id}:")
                }

    @staticmethod
    def _background_task_signature(tasks: list[dict], monitors: list[dict], children: list[dict] | None = None, elicitations: list[dict] | None = None) -> tuple:
        # Revisions detect output changes even when a bounded tail stays full.
        # Only task state and captured-output revisions change this signature.
        task_sig = tuple(
            (
                task["shell_id"],
                task["running"],
                task["exit_code"],
                task.get("output_revision", len(task["output"])),
            )
            for task in tasks
        )
        # Child activity bodies are large; their revision stands in for them.
        child_sig = [
            {key: value for key, value in child.items() if key != "activity"}
            for child in children or []
        ]
        return task_sig, json.dumps(monitors, sort_keys=True), json.dumps(child_sig, sort_keys=True), json.dumps(elicitations or [], sort_keys=True)

    def task_elicitations_for_chat(self, chat_id: str) -> list[dict]:
        from cairnly_sdk.mcp.elicitation import find_handler

        # A request stays pending until its handler resolves and unregisters.
        pending = self._task_elicitations.get(chat_id, {})
        active = {key: value for key, value in pending.items() if find_handler(key) is not None}
        if active:
            self._task_elicitations[chat_id] = active
        else:
            self._task_elicitations.pop(chat_id, None)
        return list(active.values())

    def subagent_tasks_for_chat(self, chat_id: str) -> list[dict]:
        return self._public_snapshots(self._subagent_snapshots(self.chat_agents.get(chat_id)))

    @staticmethod
    def _subagent_snapshots(agent: Any) -> list[dict]:
        return SessionManager._subagent_snapshots_of(getattr(agent, "task_managers", lambda: ())())

    @staticmethod
    def _subagent_snapshots_of(managers: Sequence[Any]) -> list[dict]:
        from local_runtime.harness.task_listener import subagent_task_snapshots

        return subagent_task_snapshots(managers)

    @staticmethod
    def _public_snapshots(snapshots: list[dict]) -> list[dict]:
        return [
            {key: value for key, value in snapshot.items() if not key.startswith("_")}
            for snapshot in snapshots
        ]

    async def stop_task(self, chat_id: str, task_id: str) -> bool:
        """Stop a task only through the registry owned by the requested chat."""
        agent = self.chat_agents.get(chat_id)
        for registry in getattr(agent, "task_managers", lambda: ())():
            task = registry.tasks.get(task_id)
            handle = registry.handles.get(task_id)
            status = getattr(getattr(handle, "status", None), "value", getattr(handle, "status", None))
            if task is None or task.done() or status in {"completed", "failed", "cancelled"}:
                continue
            self._forget_monitor(chat_id, agent, task_id)
            stopped = await registry.hard_cancel(task_id)
            if stopped:
                await asyncio.wait({task}, timeout=1)
                # Only this chat changed.
                await self._broadcast_task_state(chat_id)
            return stopped
        return False

    def task_monitors_for_chat(self, chat_id: str) -> list[dict]:
        listener = getattr(self, "task_listener", None)
        return listener.monitor_snapshots(chat_id) if listener is not None else []

    def background_task_state_for_chat(self, chat_id: str) -> dict:
        return {"tasks": self.background_tasks_for_chat(chat_id), "monitors": self.task_monitors_for_chat(chat_id), "subagent_tasks": self.subagent_tasks_for_chat(chat_id), "task_elicitations": self.task_elicitations_for_chat(chat_id), "interrupted_tasks": self.interrupted_tasks_for_chat(chat_id)}

    def interrupted_tasks_for_chat(self, chat_id: str) -> list[dict]:
        return getattr(self, "_interrupted_tasks", {}).get(chat_id, [])

    async def recover_background_tasks(self) -> None:
        """At startup: reconcile work an earlier Runtime process left running."""
        from local_runtime.chat.task_records import recover_background_tasks

        try:
            self._interrupted_tasks = await recover_background_tasks(
                self.background_task_store, self.steering_queue
            )
        except Exception:
            logger.warning("Could not reconcile background tasks", exc_info=True)

    async def cancel_task_monitor(self, chat_id: str, task_id: str) -> bool:
        agent = self.chat_agents.get(chat_id)
        if agent is None:
            return False
        cancelled = self._forget_monitor(chat_id, agent, task_id)
        await self._broadcast_task_state(chat_id)
        return cancelled

    def _forget_monitor(self, chat_id: str, agent: Any, task_id: str) -> bool:
        """Drop the agent's subscription to a task, so its end wakes nobody.

        A task the user stops must not start a turn just to report that stop.
        Cancel before stopping: the end can be observed and delivered while
        the stop is still being awaited.
        """
        listener = getattr(self, "task_listener", None)
        if listener is None:
            return False
        result = listener.listen(chat_id, getattr(agent, "_backend", None), task_id, cancel=True)
        return result["cancelled"]

    async def _broadcast_task_state(self, chat_id: str) -> None:
        """Publish the chat's complete task state now, ahead of the next poll."""
        if self._emit_stream_event is None:
            return
        state = self.background_task_state_for_chat(chat_id)
        self._last_bg_sigs[chat_id] = self._background_task_signature(
            state["tasks"], state["monitors"], state["subagent_tasks"], state["task_elicitations"]
        )
        self._sent_activity[chat_id] = {
            child["task_id"]: child.get("activity_revision", 0) for child in state["subagent_tasks"]
        }
        await self._emit_stream_event(chat_id, "background_tasks", state)

    def _with_new_activity_only(self, chat_id: str, children: list[dict]) -> list[dict]:
        """Omit child activity the clients already have.

        A child's activity holds up to tens of kilobytes, and any other task
        change re-sends the whole list. Clients keep the activity they have
        when a snapshot omits it; a reload fetches it in full.
        """
        sent = self._sent_activity.setdefault(chat_id, {})
        out = []
        for child in children:
            revision = child.get("activity_revision", 0)
            if child.get("activity") is not None and sent.get(child["task_id"]) == revision:
                child = {key: value for key, value in child.items() if key != "activity"}
            sent[child["task_id"]] = revision
            out.append(child)
        return out

    def background_tasks_for_chat(self, chat_id: str) -> list[dict]:
        """Current background-task snapshots (with ``started_at`` stamped) for a
        chat's live agent — used to hydrate the panel on chat load. Reuses the
        same started-at stamps as the poll so elapsed time is continuous. Empty
        when the chat has no resident agent (its shells, if any, are gone)."""
        agent = self.chat_agents.get(chat_id)
        if agent is None or not hasattr(agent, "background_task_snapshots"):
            return []
        return self._tasks_with_started_at(chat_id, agent.background_task_snapshots())

    async def background_foreground_task(self, chat_id: str, exec_id: str) -> bool:
        """Transfer only an execution belonging to this chat, then publish it."""
        agent = self.chat_agents.get(chat_id)
        mover = getattr(agent, "background_foreground_execution", None)
        if mover is None:
            return False
        moved = await mover(exec_id)
        if moved:
            await self._broadcast_task_state(chat_id)
        return moved

    async def kill_background_task(self, chat_id: str, shell_id: str) -> bool:
        """Kill one background shell on user request, then re-broadcast.

        Returns ``True`` when a still-running shell was killed. After the kill
        the fresh snapshot is emitted to the chat room so every client flips
        the card to its stopped state immediately instead of waiting for the
        next poll (and so the exit code/tail are final).
        """
        agent = self.chat_agents.get(chat_id)
        if agent is None or not hasattr(agent, "kill_background_shell"):
            return False
        self._forget_monitor(chat_id, agent, shell_id)
        killed = await asyncio.to_thread(agent.kill_background_shell, shell_id)
        if killed:
            await self._broadcast_task_state(chat_id)
        return killed

    def _tasks_with_started_at(self, chat_id: str, snapshots: list[dict]) -> list[dict]:
        """Give each shell a start time and, once finished, an end time.

        ``started_at`` lets the client show live elapsed while a shell runs;
        ``ended_at`` lets it show the actual *run duration* once finished
        instead of a growing wall-clock age. A shell reports its own times, so
        a command handed to the background counts from its spawn. A snapshot
        without them falls back to when the poll first saw the change.
        """
        live = {f"{chat_id}:{t['shell_id']}" for t in snapshots}
        for task in snapshots:
            key = f"{chat_id}:{task['shell_id']}"
            started = task.get("started_at")
            task["started_at"] = (
                started if isinstance(started, int | float)
                else self._bg_started_at.setdefault(key, time.time())
            )
            if task.get("running"):
                self._bg_ended_at.pop(key, None)
                task["ended_at"] = None
            else:
                ended = task.get("ended_at")
                task["ended_at"] = (
                    ended if isinstance(ended, int | float)
                    else self._bg_ended_at.setdefault(key, time.time())
                )
        # Drop stamps for shells this chat no longer has.
        for key in list(self._bg_started_at):
            if key.startswith(f"{chat_id}:") and key not in live:
                del self._bg_started_at[key]
                self._bg_ended_at.pop(key, None)
        return snapshots

    async def close_all(self) -> None:
        await self.chat_context_index.close()
        await self.stop_background_task_poll()
        # The next process reports the work this one is about to stop.
        try:
            await self.background_task_store.mark_shutdown()
        except Exception:
            logger.warning("Could not record interrupted background tasks", exc_info=True)
        self.task_listener.clear()
        await self.bots.close()
        await self.chat_titler.close()
        await self.prompt_suggester.close()
        # Drop warm-ups first: a half-connected workspace would otherwise keep
        # shutdown waiting on an MCP handshake nobody is going to use.
        warm_tasks = list(self._warm_tasks)
        for task in warm_tasks:
            task.cancel()
        if warm_tasks:
            await asyncio.gather(*warm_tasks, return_exceptions=True)
        self._warm_tasks.clear()
        await self.chat_agents.close_all()
        await self.workspace_registry.close_all()
        await self.llm_registry.aclose()
        await self.gateway.aclose()
        self.recovery_store.close()
