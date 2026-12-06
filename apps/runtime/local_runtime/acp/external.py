"""An external agent's chat: everything but how the agent is reached.

A chat on an external agent (an ACP agent, or one Cairnly speaks natively, such
as Codex) shares the native chat's turn locking, lifecycle, submission
deduplication, queues and transcript, without building a Cairnly model.
:class:`ExternalChatAgent` adds what every external agent gets the same way:

- Cairnly's own tools (inline pages, artifacts, the desktop browser, Cairnly's
  skills, questions, the sub-agent, the transcript) as a
  :class:`~local_runtime.acp.toolkit.CairnlyToolkit`, and the guidance for them;
- the approval sheet, with Cairnly's permission policy and "Allow for this chat";
- Cairnly's question sheet;
- the handover of turns the agent's session has not seen;
- Scratchpad attachments, Plan mode, and turn persistence.

A subclass connects one kind of agent and runs one prompt on it; see the
hooks below. :class:`~local_runtime.acp.chat.AcpChatAgent` speaks ACP;
:mod:`local_runtime.acp.native` holds the agents Cairnly speaks natively.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import hashlib
import json
import secrets
import time
from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
from contextlib import aclosing
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, ClassVar, cast

import anyio
import structlog
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage
from cairnly_sdk.mcp.elicitation import _current_elicitation_emitter

from local_runtime.acp.attachments import prompt_with_attachments
from local_runtime.acp.context import (
    Handoff,
    compose_prompt,
    instructions_digest,
    render_handoff,
    unseen_records,
)
from local_runtime.acp.external_tools import (
    ASK_USER_QUESTION,
    CairnlyToolsMixin,
)
from local_runtime.acp.options import (
    HarnessCommand,
    HarnessOption,
    is_plan_mode,
    mode_option,
    plan_mode,
)
from local_runtime.acp.permissions import allowed_by_policy, chat_scope
from local_runtime.acp.plans import accepted_plan, publish_plan
from local_runtime.acp.projection import TurnProjection
from local_runtime.acp.registry import HarnessRegistry
from local_runtime.acp.steering import TurnSteering, steering_text
from local_runtime.acp.toolkit import QUIET_TOOLS, CairnlyToolkit
from local_runtime.acp.cairnly_subagent import (
    TurnChannels,
    CairnlySubAgent,
)
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.history_records import _records_from_lines
from local_runtime.chat.services import ChatServices
from local_runtime.chat.stream.turn_context import current_turn_stream
from local_runtime.chat.turn.seed import scratch_content_part
from local_runtime.composer import normalize_composer_preferences
from local_runtime.harness.tools.approval import request_external_approval
from local_runtime.persistence.chat.chat_turns import (
    _build_committed_message,
    _sanitize_error_for_history,
)
from local_runtime.schemas.storage import PreparedTurn, TurnPersistenceInput
from local_runtime.scratchpad.schema import ScratchResolvedRef
from local_runtime.scratchpad.validation import require_ordered_scratch_refs

if TYPE_CHECKING:
    from cairnly_sdk.core.composer import ComposerPreferences as SdkComposerPreferences

logger = structlog.get_logger(__name__)

# Chat metadata: this chat's session in each harness it has run in, so a chat
# that moves to another harness and back resumes the session it left.
SESSIONS_KEY = "acp_sessions"
LEGACY_SESSION_KEY = "acp_session"
# How often a running turn looks for messages steered into it, and how long
# a delivery under way may take to finish when the turn ends.
STEERING_POLL_SECONDS = 0.5
STEERING_SETTLE_SECONDS = 5.0

# The agent's id for the Cairnly tool call being served, set by a native adapter
# while it serves one in-process; the sub-agent reports into that call's card.
serving_tool_call: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "serving_tool_call", default=None
)


def session_bindings(metadata: dict[str, Any]) -> dict[str, dict[str, Any]]:
    bindings = dict(metadata.get(SESSIONS_KEY) or {})
    legacy = metadata.get(LEGACY_SESSION_KEY)
    if isinstance(legacy, dict) and isinstance(legacy.get("harness_id"), str):
        bindings.setdefault(legacy["harness_id"], legacy)
    return bindings


@dataclass(frozen=True)
class PromptOutcome:
    """How one prompt ended, in Cairnly's terms and the agent's own."""

    # Cairnly's finish reason: ``stop``, ``length``, ``error``, ``user_stopped``, ``interrupted``.
    reason: str = "stop"
    error: str | None = None
    # What the agent said (ACP's ``end_turn``, Codex's ``completed``).
    native_reason: str | None = None


class ExternalChatAgent(CairnlyToolsMixin, ChatAgent):
    """A chat whose turns run on an external agent; subclasses connect one kind.

    Hooks a subclass provides:

    - :meth:`_connect` / :meth:`_disconnect` / :meth:`_connected`: start the
      agent and open (or resume) the chat's session on it, using and updating
      ``self._binding``; set ``self.options`` and ``self.commands``.
    - :meth:`_offer_tools`: make the chat's :class:`CairnlyToolkit` reachable by the
      agent; False when it cannot be (no guidance is sent then).
    - :meth:`_apply_options`: bring the agent's settings to the chat's picks.
    - :meth:`_new_projection`: the turn's projection of the agent's events.
    - :meth:`_run_prompt`: send one prompt and wait until the agent ends the
      turn, publishing each event through :meth:`_publish`.

    :meth:`_guidance_in_session` says the agent took Cairnly's guidance as system
    instructions when it started or its session opened; otherwise the guidance
    travels in the first prompt of a session (and again when it changes).

    ``history_modes`` names the history operations the agent's own session can
    follow (``edit``, ``regenerate``): the chat rewinds it first
    (:meth:`_rewind`), then the transcript is rewritten as for a native turn.
    Every agent can resume a stopped turn (``continue``): its session still
    holds the work done before the stop.
    """

    history_modes: ClassVar[frozenset[str]] = frozenset()
    # Whether the agent compacts its own context when asked (Cairnly's /compact).
    compacts: ClassVar[bool] = False

    def __init__(
        self,
        *,
        harness_id: str,
        harnesses: HarnessRegistry,
        chat_id: str,
        services: ChatServices,
    ) -> None:
        super().__init__(chat_id=chat_id, services=services)
        self.harness_id = harness_id
        self._services = services
        self._harnesses = harnesses
        # Cairnly's own runtime for the chat, built when the agent first delegates.
        self._cairnly_subagent: CairnlySubAgent | None = None
        self._turn_channels: TurnChannels | None = None
        # Cairnly sub-agents running for the current turn; they end with it.
        self._subagent_runs: set[asyncio.Task[str]] = set()
        # The agent's mode as the chat last set it; another one is the agent's own move.
        self._applied_mode: str | bool | None = None
        self._cwd: Path | None = None
        # What the user allowed "for this chat": ChatScope keys, in memory only.
        self._chat_allows: set[str] = set()
        self._binding: dict[str, Any] = {}
        # Compactions the agent did itself in the running turn (tokens before, if said).
        self._compacted_in_turn: list[int | None] = []
        # The agent's own settings for the live session (model, mode, …).
        self.options: list[HarnessOption] = []
        # The agent's own slash commands (and skills), as it last listed them.
        self.commands: list[HarnessCommand] = []
        self._desktop = (
            services.desktop_mcp.for_chat(chat_id) if services.desktop_mcp is not None else None
        )
        self._toolkit: CairnlyToolkit | None = None
        self._tools_offered = False
        self._cairnly_guidance = ""
        self._cairnly_skills: list[tuple[str, str]] = []
        self._events: asyncio.Queue | None = None
        self._projection: TurnProjection | None = None
        # The lifecycle has one approval state; agents may ask in parallel.
        self._approval_lock = asyncio.Lock()

    # -- Hooks ---------------------------------------------------------------

    def _connected(self) -> bool:
        raise NotImplementedError

    async def _connect(self, *, cwd: Path, fingerprint: str, owner: str) -> None:
        raise NotImplementedError

    async def _disconnect(self) -> None:
        raise NotImplementedError

    def _offer_tools(self, toolkit: CairnlyToolkit) -> bool:
        raise NotImplementedError

    async def _apply_options(self) -> None:
        raise NotImplementedError

    def _new_projection(self, turn_id: str) -> TurnProjection:
        raise NotImplementedError

    async def _run_prompt(self, text: str, attached: list[ScratchResolvedRef]) -> PromptOutcome:
        raise NotImplementedError

    def _guidance_in_session(self) -> bool:
        return False

    async def _rewind(self, before_message_id: str) -> None:
        """Take the agent's session back to before this user message (``history_modes``)."""
        raise NotImplementedError

    def _execution_details(self) -> dict[str, Any]:
        """Facts about the turn the agent's session needs later (its own turn id, say)."""
        return {}

    async def _compact_session(self) -> int | None:
        """Have the agent compact its own context (``compacts``).

        Returns the tokens it held before, when it says; raises if it could not.
        """
        raise NotImplementedError

    async def _steer(self, texts: list[str]) -> bool:
        """Give the running turn messages steered into it; False when the agent cannot.

        One that cannot gets them with its next turn instead.
        """
        return False

    async def _subagent_card(
        self, projection: TurnProjection, description: str, prompt: str
    ) -> tuple[str | None, list[dict[str, Any]]]:
        """The tool card a ``subagent`` call reports into, and any update to send first.

        A native adapter serves Cairnly's tools in-process and names the call it is
        serving (``serving_tool_call``); an ACP agent's card is found otherwise.
        """
        native = serving_tool_call.get()
        return (projection.call_id(native) if native else None), []

    # -- Lifecycle -----------------------------------------------------------

    async def _check_inputs(self) -> None:
        chat = await self._chat_store.get_chat_by_id(self.chat_id)
        self._composer_prefs = normalize_composer_preferences(
            chat.metadata.get("composer_preferences")
        )
        if self._composer_prefs.harness_id != self.harness_id:
            raise ValueError("Harness changed while this agent was in use; send again")
        if not self._connected():
            self._invalidated = True

    def invalidate_for_preferences(self, preferences: Any) -> bool:
        self._composer_prefs = normalize_composer_preferences(preferences)
        return False

    async def _abandon_build(self) -> None:
        await self._disconnect()
        await super()._abandon_build()

    async def _build(self) -> None:
        await self._disconnect()
        owner, workspace_id = await self._chat_store.get_chat_ownership(self.chat_id)
        self._user_id, self._user_email = await self._auth.effective_identity(user_id=owner)
        row = await self._workspace_store.get_required(workspace_id)
        cwd = self._cwd = Path(row.cwd or row.workspace_root).resolve()
        # The agent owns the session, so a reinstalled or relocated executable
        # (an nvm switch, a different PATH, a new override) can still load it.
        fingerprint = hashlib.sha256(json.dumps([self.harness_id, str(cwd)]).encode()).hexdigest()
        chat = await self._chat_store.get_chat_by_id(self.chat_id)
        self._binding = dict(session_bindings(chat.metadata).get(self.harness_id) or {})
        self.workspace_id = workspace_id
        self._llm_id = f"acp:{self.harness_id}"
        self._harness_mode = "edit"
        started = time.perf_counter()
        await self._cairnly_tools(workspace_id, Path(row.workspace_root), cwd)
        tools_ready = time.perf_counter()
        await self._connect(cwd=cwd, fingerprint=fingerprint, owner=owner)
        # What a chat's first turn waits for before the agent sees its prompt.
        logger.info(
            "external_agent_built",
            harness=self.harness_id,
            cairnly_tools_ms=round((tools_ready - started) * 1000),
            connect_ms=round((time.perf_counter() - tools_ready) * 1000),
        )

    async def suspend(self) -> None:
        await super().suspend()
        if self.state == ChatAgentState.SUSPENDED:
            await self._disconnect()

    async def close(self) -> None:
        task = self.current_turn_task
        if task is not None and task is not asyncio.current_task() and not task.done():
            await self.request_stop(by_user=False)
            await asyncio.gather(task, return_exceptions=True)
        await self._disconnect()
        if self._desktop is not None:
            await self._desktop.close()
        subagent, self._cairnly_subagent = self._cairnly_subagent, None
        if subagent is not None:
            await subagent.close()
        await super().close()

    async def run_turn(
        self, *, prompt: str | None, mode: str = "append", **kwargs: Any
    ) -> AsyncGenerator[dict[str, Any], None]:
        if mode == "compact" and not self.compacts:
            raise ValueError("Compacting is not supported by this agent; start a new chat")
        if mode not in {"append", "continue", "compact", *self.history_modes}:
            raise ValueError(f"{mode} is not supported by this agent; start a new chat")
        if any(
            kwargs.get(name)
            for name in ("images", "resume_response", "resume_elicitation", "resume_model_request")
        ):
            raise ValueError("URL images and suspended native turns are not supported here")
        async with aclosing(super().run_turn(prompt=prompt, mode=mode, **kwargs)) as turn:
            async for event in turn:
                yield event

    async def _save_binding(self) -> None:
        chat = await self._chat_store.get_chat_by_id(self.chat_id)
        bindings = session_bindings(chat.metadata)
        bindings[self.harness_id] = {"harness_id": self.harness_id, **self._binding}
        await self._chat_service.update_chat(
            self.chat_id, chat.user_id, metadata_updates={SESSIONS_KEY: bindings}
        )

    # -- Asking the user -----------------------------------------------------

    async def _publish(self, event: dict[str, Any]) -> None:
        events = self._events
        if events is not None:
            await events.put(event)

    async def _ask(self, call: dict[str, Any]) -> ApprovalResponseMessage | None:
        """Show one approval or question in the sheet; None when the turn ends first.

        One at a time: each moves STREAMING → WAITING_FOR_APPROVAL and back,
        so a parallel request (permissions, questions) cannot hit an invalid
        transition.
        """
        async with self._approval_lock:
            if self._projection is None or self._stop_requested:
                return None
            await self._lifecycle_controller.approval_requested()
            try:
                return await request_external_approval([call], publish=self._publish)
            finally:
                if self.state == ChatAgentState.WAITING_FOR_APPROVAL and not self._stop_requested:
                    await self._lifecycle_controller.approval_resolved()

    async def _authorize(
        self,
        fields: dict[str, Any],
        *,
        call_id: str,
        title: str,
        args: Any,
        bridged: str | None = None,
        before_asking: Callable[[], Awaitable[None]] | None = None,
        view: tuple[str, dict[str, Any]] | None = None,
        reason: str | None = None,
    ) -> bool | None:
        """Whether one of the agent's tool calls may run once; None when the turn ended.

        ``fields`` describe the call as ACP does (``kind``, ``locations``,
        ``raw_input``), which is what Cairnly's policy reads. Cairnly's display tools
        and the policy's safe calls are allowed without asking, as is anything
        the user allowed for this chat; the rest goes to the approval sheet.
        The sheet is shown the Cairnly tool the call is drawn as (``view``, else
        its card): a command as ``$ command``, an edit as its diff, as Cairnly's
        own approvals are; ``title`` and ``args`` when it is no Cairnly tool.
        """
        if bridged in QUIET_TOOLS:
            # Cairnly's display and read-only tools never ask in a native run either.
            return True
        folder = self._cwd or Path.home()
        scope = chat_scope(fields, folder, bridged=bridged)
        if allowed_by_policy(fields, folder) or (
            scope is not None and scope.key in self._chat_allows
        ):
            return True
        if self._non_interactive:
            return False
        if before_asking is not None:
            await before_asking()
        if view is None and self._projection is not None:
            view = self._projection.drawn_as(call_id)
        tool_name, shown = view if view is not None else (title, args)
        response = await self._ask(
            {
                "tool_call_id": call_id,
                "tool_name": tool_name,
                "args": shown,
                **({"reason": reason} if reason else {}),
                # "Allow for this chat": remembered here, never as a persistent rule.
                "persist_scope": "chat" if scope is not None else "none",
                "persist_options": (
                    [{"label": scope.label, "pattern": scope.key}] if scope is not None else []
                ),
            }
        )
        if response is None:
            return None
        decision = response.decisions.get(call_id)
        approved = decision is not None and decision.approved
        if approved and decision is not None and decision.persist and scope is not None:
            self._chat_allows.add(scope.key)
        return approved

    async def ask_user(self, questions: list[dict[str, Any]], call_id: str) -> list[str] | None:
        """The user's answers to Cairnly-style questions, or None when dismissed or unanswerable."""
        if self._projection is None or self._non_interactive:
            return None
        response = await self._ask(
            {
                "tool_call_id": call_id,
                "tool_name": ASK_USER_QUESTION,
                "args": {"questions": questions},
                "persist_options": [],
            }
        )
        answer = response.answers.get(call_id) if response is not None else None
        return None if answer is None or answer.cancelled else list(answer.answers)

    # -- Settings and Plan mode ----------------------------------------------

    def options_for(self, picks: Mapping[str, str | bool]) -> list[HarnessOption] | None:
        """The settings these picks would give, from what the live session knows (None: ask)."""
        return None

    def _wanted_picks(self) -> dict[str, str | bool]:
        """The chat's picks, with Cairnly's Plan mode as the agent's own plan mode."""
        prefs = self._composer_prefs
        picks = dict(prefs.harness_options) if prefs is not None else {}
        planning = plan_mode(self.options)
        if prefs is not None and planning is not None:
            option, value = planning
            if prefs.mode == "plan":
                picks[option.id] = value
            elif picks.get(option.id) == value:
                # Out of Cairnly's Plan mode (an accepted plan): the agent's default.
                picks.pop(option.id)
        return picks

    async def _show_plan(self, markdown: str) -> None:
        """A plan the agent proposed, in Cairnly's plan card for the user to review."""
        assert self.workspace_id is not None
        await self._publish(
            await publish_plan(
                markdown,
                workspace_id=self.workspace_id,
                chat_id=self.chat_id,
                meta_store=self._meta_store,
                message_store=self._message_store,
                harness_id=self.harness_id,
            )
        )

    def _note_applied_mode(self) -> None:
        mode = mode_option(self.options)
        self._applied_mode = mode.current_value if mode is not None else None

    async def _adopt_agent_mode(self) -> None:
        """Keep a mode the agent switched to itself (out of plan, say) as the chat's pick.

        Otherwise the next turn would put it back: Claude leaves plan mode when
        its plan is accepted, and the chat's Plan mode follows, as Cairnly's own
        plan mode ends when a plan is accepted.
        """
        mode = mode_option(self.options)
        prefs = self._composer_prefs
        if mode is None or prefs is None or mode.current_value == self._applied_mode:
            return
        current = mode.current_value
        self._applied_mode = current
        planning = is_plan_mode(mode, current)
        updated = prefs.model_copy(
            update={
                "harness_options": {**prefs.harness_options, mode.id: current},
                "mode": "plan" if planning else ("edit" if prefs.mode == "plan" else prefs.mode),
            }
        )
        chat = await self._chat_store.get_chat_by_id(self.chat_id)
        await self._chat_service.update_chat(
            self.chat_id,
            chat.user_id,
            # The SDK stores it with model_dump(); the runtime's model has more fields.
            composer_preferences=cast("SdkComposerPreferences", updated),
        )
        self._composer_prefs = updated
        publisher = self._services.preferences_publisher
        if publisher is not None and self.workspace_id is not None:
            publisher.updated(
                workspace_id=self.workspace_id, chat_id=self.chat_id, preferences=updated
            )

    # -- Turns ---------------------------------------------------------------

    def _compact_history(self) -> AsyncGenerator[dict[str, Any], None]:
        return self._compaction()

    async def _compaction(self) -> AsyncGenerator[dict[str, Any], None]:
        """Cairnly's /compact on an external agent: the agent compacts its own context."""
        base = {"compaction_id": f"compaction-manual-{secrets.token_hex(8)}", "reason": "manual"}
        yield {"type": "compaction_started", **base, "message": "Compacting conversation…"}
        tokens = await self._compact_session()
        yield await self._compaction_marker(tokens)
        yield {
            "type": "compaction_finished",
            **base,
            "status": "completed",
            "message": "Conversation compacted.",
        }

    async def _compaction_marker(self, tokens: int | None) -> dict[str, Any]:
        """The transcript's "compacted" line for a compaction the agent did itself.

        UI-only (``append_runtime_activity``): Cairnly's own history is untouched,
        since the agent holds the context. The live event to publish.
        """
        assert self.workspace_id is not None
        label = next(
            (choice.label for choice in self._harnesses.list() if choice.id == self.harness_id),
            self.harness_id,
        )
        summary = f"{label} compacted its context" + (
            f" ({tokens:,} tokens before)." if tokens else "."
        )
        now = datetime.now(UTC).isoformat()
        record = {
            "message_id": f"cmp_{secrets.token_hex(8)}",
            "chat_id": self.chat_id,
            "role": "system",
            "content": f"[compacted] {summary}",
            "metadata": {"kind": "compaction", "summary": summary},
            "content_parts": None,
            "created_at": now,
            "updated_at": now,
        }
        await self._message_store.append_runtime_activity(
            workspace_id=self.workspace_id, chat_id=self.chat_id, record=record
        )
        return {"type": "compaction", "summary": summary, "tokens_summarized": tokens or 0}

    def _handoff_record(self, handoff: Handoff) -> dict[str, Any]:
        """The handoff as the reply's row names it: harnesses by their labels."""
        labels = {choice.id: choice.label for choice in self._harnesses.list()}
        record = handoff.record()
        record["from"] = [labels.get(source, source) for source in handoff.sources]
        return record

    def _session_id(self) -> str | None:
        session = self._binding.get("session_id")
        return session if isinstance(session, str) else None

    async def _prepare_with_attachments(
        self,
        refs: list[Any],
        draft_id: str | None,
        **turn: Any,
    ) -> tuple[PreparedTurn, list[ScratchResolvedRef]]:
        """Write the user's turn with its Scratchpad attachments, as a native turn does.

        A draft's items are claimed into the chat, the user line is written,
        and the claim is finalized (or rolled back when the line never became
        durable). The attachments then resolve to the chat's input files.
        """
        assert self.workspace_id is not None
        workspace_id, scratchpad = self.workspace_id, self._scratchpad
        if not refs:
            return await self._turn_persistence.prepare_turn(
                workspace_id=workspace_id, chat_id=self.chat_id, **turn
            ), []
        if scratchpad is None:
            raise RuntimeError("Scratchpad is unavailable in this runtime")
        require_ordered_scratch_refs(turn.get("prompt") or "", refs)
        message_id = self._message_store.reserve_user_message_id()
        claim = {"user_message_id": message_id, "submission_id": turn.get("submission_id")}
        if draft_id:
            claimed = await scratchpad.claim(draft_id, workspace_id, self.chat_id, refs, **claim)
            items = [claimed.references[ref.ref_id] for ref in refs]
        else:
            items = await scratchpad.resolve_chat_refs(workspace_id, self.chat_id, refs)
        parts = [scratch_content_part(item, order=index) for index, item in enumerate(items)]
        try:
            prepared = await self._turn_persistence.prepare_turn(
                workspace_id=workspace_id,
                chat_id=self.chat_id,
                scratch_refs=parts,
                user_message_id=message_id,
                **turn,
            )
        except BaseException:
            if draft_id:
                with anyio.CancelScope(shield=True):
                    durable = await self._message_store.has_message_id(
                        workspace_id, self.chat_id, message_id
                    )
                    settle = scratchpad.finalize_claim if durable else scratchpad.rollback_claim
                    await settle(draft_id, workspace_id, self.chat_id, refs, **claim)
            raise
        if draft_id:
            with anyio.CancelScope(shield=True):
                await scratchpad.finalize_claim(draft_id, workspace_id, self.chat_id, refs, **claim)
        attached = await scratchpad.resolve_chat_refs(workspace_id, self.chat_id, refs)
        return prepared, list(attached)

    def _end_turn(self) -> None:
        self._events = self._projection = None
        self._turn_channels = None
        self._stop_subagents()

    async def _stream_turn(
        self,
        *,
        prompt: str | None = None,
        mode: str = "append",
        submission_id: str | None = None,
        submission_payload_hash: str | None = None,
        queue_id: str | None = None,
        scheduled_task: dict[str, Any] | None = None,
        runtime_event: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> AsyncGenerator[dict[str, Any], None]:
        llm_id = self._llm_id
        assert self.workspace_id and self._user_id and llm_id and self._connected()
        self._compacted_in_turn = []
        if submission_id is not None:
            previous = await self._message_store.find_submission(
                workspace_id=self.workspace_id, chat_id=self.chat_id, submission_id=submission_id
            )
            if previous is not None:
                if previous[1] != submission_payload_hash:
                    raise ValueError("Submission ID was already used for a different prompt")
                yield {
                    "type": "prompt_committed",
                    "user_message_id": previous[0],
                    "submission_id": submission_id,
                    "duplicate": True,
                }
                yield {"type": "done", "duplicate": True}
                return
        parent_message_id = kwargs.get("parent_message_id")
        if mode in self.history_modes:
            if not parent_message_id:
                raise ValueError(f"{mode.capitalize()} requires a parent_message_id.")
            # The agent's session goes back first; the transcript follows below.
            await self._rewind(parent_message_id)
        lines = await self._message_store.read_ui_history(
            workspace_id=self.workspace_id, chat_id=self.chat_id
        )
        records = _records_from_lines(lines, chat_id=self.chat_id)
        if mode in self.history_modes:
            # What remains once the edited turn and everything after it go.
            cut = next(
                (i for i, record in enumerate(records) if record.message_id == parent_message_id),
                len(records),
            )
            records = records[:cut]
        unseen = unseen_records(records, seen_through=self._binding.get("seen_through"))
        await self._apply_options()
        refs = list(kwargs.get("scratch_refs") or [])
        prepared, attached = await self._prepare_with_attachments(
            refs,
            kwargs.get("scratch_draft_id"),
            prompt=prompt,
            mode=mode,
            parent_message_id=parent_message_id if mode != "append" else None,
            queue_id=queue_id,
            scheduled_task=scheduled_task,
            submission_id=submission_id,
            submission_payload_hash=submission_payload_hash,
            runtime_event=runtime_event,
        )
        effective_prompt = prepared.effective_prompt or ""
        # A slash command goes to the agent as typed, so its own commands work;
        # the guidance and handoff then wait for the next prompt.
        command = effective_prompt.lstrip().startswith("/")
        in_session = self._guidance_in_session()
        guidance = "" if command or in_session else self._cairnly_guidance
        # Guidance given at launch counts as seen, so a later fallback to the
        # prompt (it grew too long for the flag) sends it again.
        digest = instructions_digest(self._cairnly_guidance if in_session else guidance)
        assert self.workspace_id is not None
        # In the prompt, as T3 Code sends it: not left to the session or the handover.
        accepted = (
            None
            if command
            else await accepted_plan(
                workspace_id=self.workspace_id, chat_id=self.chat_id, meta_store=self._meta_store
            )
        )
        if accepted is not None:
            unseen = [
                record
                for record in unseen
                if record.role != "plan" or (record.metadata or {}).get("slug") != accepted[0]
            ]
        handoff = None if command else render_handoff(unseen, transcript_tools=self._tools_offered)
        # Attachments named where the user put them, with where each is saved.
        user_text = prompt_with_attachments(effective_prompt, attached)
        agent_prompt = (
            user_text
            if command
            else compose_prompt(
                user_text,
                instructions=(
                    guidance if guidance and self._binding.get("instructions") != digest else None
                ),
                handoff=handoff.text if handoff else None,
                plan=accepted[1] if accepted else None,
            )
        )
        events = self._events = asyncio.Queue(maxsize=256)
        projection = self._projection = self._new_projection(prepared.user_message_id)
        steering = TurnSteering(self._steering_queue, self.chat_id, self._publish)
        # Messages steered while no turn ran (the runtime's wakeup turn) go now.
        waiting = await steering.pending()
        if waiting:
            agent_prompt = "\n\n".join([agent_prompt, *(steering_text(row) for row in waiting)])
        # A served call may run in another task (the MCP server's): a
        # sub-agent it starts reports into this turn through these.
        self._turn_channels = TurnChannels(
            stream=current_turn_stream(), elicitation=_current_elicitation_emitter.get()
        )
        yield {
            "type": "prompt_committed",
            "user_message_id": prepared.user_message_id,
            **({"submission_id": submission_id} if submission_id else {}),
            **(
                {"user_content_parts": list(prepared.user_content_parts)}
                if prepared.user_content_parts
                else {}
            ),
        }
        if handoff is not None:
            # Shown on the reply at once, as its saved row is shown later.
            yield {
                "type": "status",
                "status": "context_handed_over",
                "handoff": self._handoff_record(handoff),
            }
        completed = object()
        if waiting:
            await steering.deliver(waiting, at=0)

        stop_watching = asyncio.Event()

        async def watch_steering() -> None:
            # Steering is checked as often as a native turn's model requests would.
            while not stop_watching.is_set():
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(stop_watching.wait(), STEERING_POLL_SECONDS)
                if stop_watching.is_set():
                    return
                rows = await steering.pending()
                # A delivery under way finishes even if the turn ends meanwhile:
                # the agent took the messages.
                if rows and await self._steer([steering_text(row) for row in rows]):
                    await steering.deliver(rows, at=len(projection.text))

        async def execute() -> PromptOutcome:
            try:
                return await self._run_prompt(agent_prompt, attached)
            finally:
                current = asyncio.current_task()
                if current is None or not current.cancelling():
                    await events.put(completed)

        task = asyncio.create_task(execute(), name=f"acp-turn:{self.chat_id}")
        watcher = asyncio.create_task(watch_steering(), name=f"acp-steering:{self.chat_id}")
        outcome = PromptOutcome()
        try:
            while True:
                event = await events.get()
                if event is completed:
                    break
                yield event
            outcome = await task
        except asyncio.CancelledError:
            outcome = PromptOutcome(
                reason=self._stop_reason if self._stop_requested else "interrupted"
            )
        except Exception as exception:
            outcome = PromptOutcome(
                reason="error", error=_sanitize_error_for_history(str(exception))
            )
            self._invalidated = True
        finally:
            stop_watching.set()
            try:
                await asyncio.wait_for(asyncio.shield(watcher), STEERING_SETTLE_SECONDS)
            except (TimeoutError, asyncio.CancelledError):
                watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
            # What the watcher published after the agent finished (a steered
            # message delivered as the turn ended) is still sent.
            late = []
            while task.done() and not events.empty():
                event = events.get_nowait()
                if event is not completed:
                    late.append(event)
            self._end_turn()
            if not task.done():
                # Release callbacks already waiting on a slow consumer, and
                # discard later events while the agent's cancel settles.
                while not events.empty():
                    events.get_nowait()
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        reason, error = outcome.reason, outcome.error
        for event in late:
            yield event

        for event in projection.finish(reason):
            yield event
        turn = TurnPersistenceInput(
            workspace_id=self.workspace_id,
            chat_id=self.chat_id,
            mode=mode,
            llm_id=llm_id,
            harness_mode="edit",
            user_id=self._user_id,
            user_message_id=prepared.user_message_id,
            started_at=prepared.started_at,
            effective_prompt=effective_prompt,
            runtime_event=runtime_event,
            model_messages=steering.model_messages(projection.text),
            final_content=projection.text,
            content_parts=projection.parts,
            service_name=self.harness_id,
            model_name=self.harness_id,
            finish_reason=reason,
            error_msg=error,
            message_metadata={
                "execution": {
                    "harness_id": self.harness_id,
                    "session_id": self._session_id(),
                    "stop_reason": outcome.native_reason,
                    **self._execution_details(),
                    # Shown as the reply's "Context handed over" row.
                    **({"handoff": self._handoff_record(handoff)} if handoff else {}),
                }
            },
        )
        if reason in {"user_stopped", "interrupted"}:
            persisted = await self._turn_persistence.persist_stopped_turn(turn)
        elif error is not None:
            persisted = await self._turn_persistence.persist_failed_turn(turn)
        else:
            persisted = await self._turn_persistence.persist_completed_turn(turn)
        self._end_turn()
        if accepted is not None and error is None and reason not in {"user_stopped", "interrupted"}:
            self._meta_store.set_accepted_plan(
                workspace_id=self.workspace_id, chat_id=self.chat_id, slug=None
            )
        acknowledged = await steering.acknowledge()
        if persisted.committed_message_id and (not command or not unseen):
            self._binding["seen_through"] = persisted.committed_message_id
        if not command or in_session:
            self._binding["instructions"] = digest
        await self._save_binding()
        await self._adopt_agent_mode()
        if acknowledged is not None:
            yield acknowledged
        if error is not None:
            yield {"type": "error", "error": error, "finish_reason": reason}
        yield persisted.committed_event or {
            "type": "committed_message",
            "mode": mode,
            "message": _build_committed_message(
                message_id=persisted.committed_message_id,
                chat_id=self.chat_id,
                user_id=self._user_id,
                role="assistant",
                content=persisted.final_content,
                content_parts=persisted.content_parts,
                ui_meta=persisted.ui_meta,
            ),
            "user_message": _build_committed_message(
                message_id=prepared.user_message_id,
                chat_id=self.chat_id,
                user_id=self._user_id,
                role="user",
                content=effective_prompt,
                content_parts=None,
                ui_meta=None,
                created_at=prepared.started_at,
            ),
        }
        # Compactions the agent did itself during the turn, after its reply.
        compacted, self._compacted_in_turn = self._compacted_in_turn, []
        for tokens in compacted:
            yield await self._compaction_marker(tokens)
        yield {"type": "done", **({"finish_reason": reason} if reason != "stop" else {})}
