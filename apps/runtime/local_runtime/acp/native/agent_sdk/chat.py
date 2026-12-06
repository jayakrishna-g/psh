"""A chat on an agent run through an Agent SDK: Anthropic's, or Qoder's fork of it.

As T3 Code runs Claude: the SDK starts the user's own CLI (signed in as they
signed it in), one process and one session per chat, saved in the chat's
metadata and resumed by id. Cairnly's guidance is appended to the agent's own
system prompt and Cairnly's tools are an in-process MCP server (``cairnly``). The
agent's permission requests go through Cairnly's policy and approval sheet, its
AskUserQuestion through Cairnly's question sheet, and ExitPlanMode's plan to Cairnly's
plan card (accepting it there takes the chat out of Plan mode). Edit and retry fork the session back to the last reply
that stays (``fork_session`` with ``resume_session_at``).

A steered message waits for the agent's running tool calls, and a sub-agent
can run for minutes, so a steer first moves running sub-agents to the
background, as T3 Code does: their Task calls return at once, the steer is
taken, and the turn stays open until they report and the agent answers them.

The two SDKs share their API, so a subclass only says which SDK it is: how
it builds a client and Cairnly's tools server, its permission results, and its
composer settings.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
from collections.abc import Mapping
from pathlib import Path
from typing import Any, ClassVar

import structlog
from mcp import types
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.external import ExternalChatAgent, PromptOutcome
from local_runtime.acp.native.agent_sdk.options import (
    MODE_OPTION,
    MODEL_OPTION,
    current,
)
from local_runtime.acp.native.agent_sdk.projection import (
    CAIRNLY_PREFIX,
    AgentSdkTurnProjection,
    tool_view,
)
from local_runtime.acp.options import HarnessCommand, HarnessOption
from local_runtime.acp.plans import PLAN_SHOWN, exit_plan_text, plan_file
from local_runtime.acp.projection import TurnProjection
from local_runtime.acp.toolkit import ToolSpec, CairnlyToolkit
from local_runtime.chat.history_records import _records_from_lines
from local_runtime.persistence.chat.chat_turns import _sanitize_error_for_history
from local_runtime.scratchpad.schema import ScratchResolvedRef

logger = structlog.get_logger(__name__)

# How long the agent may take to compact its context.
COMPACT_TIMEOUT_SECONDS = 300.0
# How long a turn waits, after its result, for a steered message to be taken.
STEER_TAKEN_GRACE_SECONDS = 5.0
INTERRUPT_GRACE_SECONDS = 5.0
# How long a steer waits for running sub-agents to move to the background.
BACKGROUND_MOVE_SECONDS = 5.0
# How long a turn waits, after its last background sub-agent reports, for the agent to answer it.
WAKE_GRACE_SECONDS = 30.0
# Settings that change on the live session; any other launch setting restarts it.
_LIVE_SETTINGS = frozenset({"model", "permission_mode"})
_READS = {"Read", "NotebookRead"}
_SEARCHES = {"Glob", "Grep", "LS"}
_EDITS = {"Edit", "MultiEdit", "Write", "NotebookEdit"}


def policy_fields(name: str, args: dict[str, Any]) -> dict[str, Any]:
    """A tool call (named as Claude Code names them) as Cairnly's policy reads one (ACP's fields)."""
    path = args.get("file_path") or args.get("notebook_path") or args.get("path")
    if name in _READS:
        return {"kind": "read", "locations": [{"path": path}] if path else []}
    if name in _SEARCHES:
        # A search with no path searches the chat's folder.
        return {"kind": "search", "locations": [{"path": path or "."}]}
    if name in _EDITS:
        return {"kind": "edit", "locations": [{"path": path}] if path else []}
    if name == "Bash":
        return {"kind": "execute", "raw_input": {"command": args.get("command", "")}}
    if name == "WebFetch":
        return {"kind": "fetch", "raw_input": {"url": args.get("url", "")}}
    return {"kind": "other", "field_meta": {"claudeCode": {"toolName": name}}}


def mcp_content(outcome: Any) -> dict[str, Any]:
    """A served Cairnly tool's result as an SDK MCP tool's return value."""
    content: list[dict[str, Any]] = []
    for block in outcome.content:
        if isinstance(block, types.TextContent):
            content.append({"type": "text", "text": block.text})
        elif isinstance(block, types.ImageContent):
            content.append({"type": "image", "data": block.data, "mimeType": block.mime_type})
    return {"content": content, "is_error": outcome.is_error}


def restart_needed(launched: dict[str, Any], wanted: dict[str, Any]) -> bool:
    """Whether a launch setting other than the model and mode changed."""
    return any(
        launched.get(key) != wanted.get(key)
        for key in (set(launched) | set(wanted)) - _LIVE_SETTINGS
    )


class AgentSdkChatAgent(ExternalChatAgent):
    """An external agent reached through its Agent SDK; subclasses name the SDK."""

    history_modes = frozenset({"edit", "regenerate"})
    compacts = True
    # "Claude", "Qoder": in logs and errors, and the ids' scope (lowercased).
    agent_label: ClassVar[str]
    # The SDK's preset for the agent's own system prompt, which Cairnly's guidance extends.
    system_prompt_preset: ClassVar[str]

    # -- What a subclass provides --------------------------------------------

    def _new_client(self, **fields: Any) -> Any:
        """A client (not connected) for these options fields."""
        raise NotImplementedError

    def _cairnly_server(self, specs: list[ToolSpec]) -> Any:
        """The SDK's in-process MCP server config serving Cairnly's tools."""
        raise NotImplementedError

    def _allow(
        self, *, updated_input: dict[str, Any] | None = None, mode: str | None = None
    ) -> Any:
        """Allow a tool call (with new input, or switching the session's mode)."""
        raise NotImplementedError

    def _deny(self, message: str, *, interrupt: bool = False) -> Any:
        raise NotImplementedError

    def _options_for(
        self,
        models: list[dict[str, Any]],
        picks: Any,
        *,
        current_mode: str | None,
    ) -> list[HarnessOption]:
        raise NotImplementedError

    def _launch_settings(self, options: list[HarnessOption]) -> dict[str, Any]:
        """Options fields a session starts with, for these picks."""
        raise NotImplementedError

    async def _after_turn(self, client: Any) -> None:
        """Anything the agent reports only on request once a turn ends."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._client: Any = None
        self._pump: asyncio.Task[None] | None = None
        self._models: list[dict[str, Any]] = []
        # What the running process was started with (effort and Fast mode are fixed).
        self._launched: dict[str, Any] = {}
        self._turn_done: asyncio.Future[Any] | None = None
        self._last_uuid: str | None = None
        self._last_user_uuid: str | None = None
        # Messages steered into the running turn that the agent has not yet taken.
        self._steered: list[str] = []
        # The agent's result while its background sub-agents still ran, and the
        # timer that ends the turn on it if the agent does not wake to answer them.
        self._held_result: Any = None
        self._wake_timer: asyncio.TimerHandle | None = None
        # The tokens the agent held before it last compacted (``compact_boundary``).
        self._compacted_from: int | None = None
        # The plan file the agent last wrote in plan mode, for ExitPlanMode.
        self._plan_file: str | None = None
        # The agent's task list, as its task tools left it (shown in the todo panel).
        self._todos: dict[str, dict[str, Any]] = {}
        self._cairnly_tools_server: Any = None
        self._session_cwd: Path | None = None

    # -- Connection ----------------------------------------------------------

    def _connected(self) -> bool:
        return self._client is not None and self._pump is not None and not self._pump.done()

    def _offer_tools(self, toolkit: CairnlyToolkit) -> bool:
        return True

    async def _disconnect(self) -> None:
        client, self._client = self._client, None
        pump, self._pump = self._pump, None
        if pump is not None:
            pump.cancel()
            await asyncio.gather(pump, return_exceptions=True)
        if client is not None:
            with contextlib.suppress(Exception):
                await client.disconnect()

    async def _connect(self, *, cwd: Path, fingerprint: str, owner: str) -> None:
        self._session_cwd = cwd
        assert self._toolkit is not None
        self._cairnly_tools_server = self._cairnly_server(await self._toolkit.specs())
        binding = self._binding
        resumable = binding.get("session_id") and (
            binding.get("fingerprint"),
            binding.get("owner"),
        ) == (fingerprint, owner)
        if resumable:
            try:
                await self._start(resume=binding["session_id"])
                return
            except Exception as error:
                # The agent no longer has the session: a new one, handed the conversation.
                logger.info(
                    "agent_sdk_session_resume_failed",
                    agent=self.agent_label,
                    error=describe_exception(error),
                )
        self._binding = {"fingerprint": fingerprint, "owner": owner}
        await self._start(resume=None)

    async def _start(
        self, *, resume: str | None, fork: bool = False, at: str | None = None
    ) -> None:
        """Start the agent's process for the chat, on a new, resumed or forked session."""
        await self._disconnect()
        config = self._harnesses.native_config(
            self.harness_id, cwd=self._session_cwd or Path.home()
        )
        settings = self._launch_settings(self.options) if self.options else {}
        client = self._new_client(
            cli_path=config.command,
            env=dict(config.env),
            cwd=str(self._session_cwd or Path.home()),
            system_prompt={
                "type": "preset",
                "preset": self.system_prompt_preset,
                "append": self._cairnly_guidance,
            },
            mcp_servers={"cairnly": self._cairnly_tools_server} if self._cairnly_tools_server else {},
            can_use_tool=self._can_use_tool,
            include_partial_messages=True,
            # Each message from Cairnly comes back once the agent takes it: the
            # turn's prompt (with the uuid a rewind names), and each steered one.
            extra_args={"replay-user-messages": None},
            resume=resume,
            fork_session=fork,
            resume_session_at=at,
            **settings,
        )
        await client.connect()
        self._client = client
        info = await client.get_server_info() or {}
        # The mode the process runs in: the one asked for, else the agent's own start.
        self._launched = {
            **settings,
            "permission_mode": info.get("current_permission_mode")
            or settings.get("permission_mode"),
        }
        self._models = [model for model in info.get("models") or [] if isinstance(model, dict)]
        self.options = self._options_for(
            self._models,
            self._composer_prefs.harness_options if self._composer_prefs else {},
            current_mode=info.get("current_permission_mode"),
        )
        self.commands = [
            HarnessCommand(
                name=str(command.get("name")),
                description=str(command.get("description") or ""),
                hint=command.get("argumentHint") or None,
            )
            for command in info.get("commands") or []
            if isinstance(command, dict) and command.get("name")
        ]
        if resume and not fork:
            self._binding["session_id"] = resume
        self._pump = asyncio.create_task(
            self._read(client), name=f"{self.agent_label.lower()}:{self.chat_id}"
        )

    async def _read(self, client: Any) -> None:
        async for message in client.receive_messages():
            kind = type(message).__name__
            if kind == "SystemMessage" and getattr(message, "subtype", None) == "init":
                session = (getattr(message, "data", None) or {}).get("session_id")
                if session:
                    self._binding["session_id"] = session
            if kind == "AssistantMessage":
                for block in getattr(message, "content", None) or []:
                    if type(block).__name__ == "ToolUseBlock":
                        written = plan_file(block.name, block.input or {})
                        self._plan_file = written or self._plan_file
            if kind == "SystemMessage" and getattr(message, "subtype", None) == "compact_boundary":
                self._note_compaction(message)
            if kind == "UserMessage" and self._steered:
                text = _prompt_text(message)
                if text in self._steered:
                    self._steered.remove(text)
            projection = self._projection
            waiting = isinstance(projection, AgentSdkTurnProjection) and (
                projection.waiting_on_background
            )
            if isinstance(projection, AgentSdkTurnProjection):
                for event in projection.message(message):
                    await self._publish(event)
                if self._held_result is not None:
                    self._watch_wake(kind, settled=waiting and not projection.waiting_on_background)
            if kind == "ResultMessage":
                done = self._turn_done
                if done is not None and not done.done():
                    if isinstance(projection, AgentSdkTurnProjection) and (
                        projection.waiting_on_background
                    ):
                        # Its background sub-agents still run: it wakes to answer them.
                        self._held_result = message
                    elif not self._steered:
                        done.set_result(message)
                    else:
                        # A message steered as the agent finished is answered
                        # next: the turn goes on until it is taken, if it is.
                        asyncio.get_running_loop().call_later(
                            STEER_TAKEN_GRACE_SECONDS, self._end_unless_steered, done, message
                        )

    # -- Cairnly's tools and the agent's requests --------------------------------

    async def _serve_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        assert self._toolkit is not None
        return mcp_content(await self._toolkit.call(name, arguments))

    async def _subagent_card(
        self, projection: TurnProjection, description: str, prompt: str
    ) -> tuple[str | None, list[dict[str, Any]]]:
        if not isinstance(projection, AgentSdkTurnProjection):
            return None, []
        return projection.card_for("subagent", {"description": description, "prompt": prompt}), []

    async def _can_use_tool(self, name: str, args: dict[str, Any], context: Any) -> Any:
        projection = self._projection
        if projection is None:
            return self._deny("No turn is running.")
        call_id = projection.call_id(getattr(context, "tool_use_id", None) or name)
        if name == "AskUserQuestion":
            return await self._ask_questions(args, call_id)
        if name == "ExitPlanMode":
            # The plan goes to Cairnly's plan card; accepting it there ends Plan mode.
            plan = await asyncio.to_thread(exit_plan_text, args, self._plan_file)
            if plan.strip():
                await self._show_plan(plan)
            return self._deny(PLAN_SHOWN)
        bridged = name.removeprefix(CAIRNLY_PREFIX) if name.startswith(CAIRNLY_PREFIX) else None
        allowed = await self._authorize(
            policy_fields(name, args),
            call_id=call_id,
            title=getattr(context, "title", None) or name,
            args=args,
            bridged=bridged,
            # The SDK may ask before its tool-use message is drawn as a card.
            view=tool_view(name, args),
        )
        if allowed is None:
            return self._deny("The turn ended.", interrupt=True)
        if not allowed:
            return self._deny("The user declined this.")
        return self._allow()

    async def _ask_questions(self, args: dict[str, Any], call_id: str) -> Any:
        raw = [question for question in args.get("questions") or [] if isinstance(question, dict)]
        questions = [
            {
                "question": str(question.get("question") or question.get("header") or ""),
                **(
                    {"options": [str(option.get("label")) for option in question["options"]]}
                    if question.get("options")
                    else {}
                ),
                **({"multiple": True} if question.get("multiSelect") else {}),
            }
            for question in raw
        ]
        answers = await self.ask_user(questions, call_id) if questions else None
        if answers is None:
            return self._deny("The user dismissed the question.")
        return self._allow(
            updated_input={
                **args,
                "answers": {
                    str(question.get("question")): answer
                    for question, answer in zip(raw, answers, strict=False)
                },
            }
        )

    def options_for(self, picks: Mapping[str, str | bool]) -> list[HarnessOption] | None:
        if not self._models:
            return None
        return self._options_for(
            self._models, dict(picks), current_mode=str(current(self.options, MODE_OPTION))
        )

    # -- Turns ---------------------------------------------------------------

    async def _apply_options(self) -> None:
        """Model and mode change live; effort and Fast mode restart on the same session."""
        wanted_options = self._options_for(
            self._models, self._wanted_picks(), current_mode=str(current(self.options, MODE_OPTION))
        )
        wanted = self._launch_settings(wanted_options)
        client = self._client
        if restart_needed(self._launched, wanted) or client is None:
            self.options = wanted_options
            await self._start(resume=self._binding.get("session_id"))
        else:
            if wanted.get("model") != self._launched.get("model") and wanted.get("model"):
                await client.set_model(wanted["model"])
            if wanted.get("permission_mode") != self._launched.get("permission_mode"):
                await client.set_permission_mode(wanted["permission_mode"])
            self._launched = {**self._launched, **wanted}
            self.options = wanted_options
        self._note_applied_mode()

    def _new_projection(self, turn_id: str) -> TurnProjection:
        return AgentSdkTurnProjection(turn_id, source=self.agent_label.lower(), todos=self._todos)

    def _guidance_in_session(self) -> bool:
        # Appended to the agent's own system prompt when the process starts.
        return True

    def _execution_details(self) -> dict[str, Any]:
        details: dict[str, Any] = {}
        if self._last_uuid:
            details["message_uuid"] = self._last_uuid
        if self._last_user_uuid:
            details["user_uuid"] = self._last_user_uuid
        model = current(self.options, MODEL_OPTION)
        if isinstance(model, str):
            details["model"] = model
        return details

    async def _history_until(self, message_id: str) -> tuple[list[Any], int]:
        """The chat's records, and where this message is among them (the end if absent)."""
        assert self.workspace_id is not None
        lines = await self._message_store.read_ui_history(
            workspace_id=self.workspace_id, chat_id=self.chat_id
        )
        records = _records_from_lines(lines, chat_id=self.chat_id)
        cut = next(
            (i for i, record in enumerate(records) if record.message_id == message_id),
            len(records),
        )
        return records, cut

    def _ran_here(self, record: Any) -> dict[str, Any] | None:
        """A reply's execution details, when this agent wrote it."""
        execution = (record.metadata or {}).get("execution") or {}
        if record.role != "assistant" or execution.get("harness_id") != self.harness_id:
            return None
        return execution

    async def _rewind(self, before_message_id: str) -> None:
        """Fork the session back to the agent's last reply before this user message."""
        records, cut = await self._history_until(before_message_id)
        for record in reversed(records[:cut]):
            execution = self._ran_here(record)
            if execution is None or not execution.get("message_uuid"):
                continue
            # A fork carries the earlier messages, so try the chat's session,
            # then the one that wrote the reply.
            for session in dict.fromkeys(
                [self._binding.get("session_id"), execution.get("session_id")]
            ):
                if not session:
                    continue
                try:
                    await self._start(resume=session, fork=True, at=execution["message_uuid"])
                except Exception as error:
                    logger.info(
                        "agent_sdk_session_fork_failed",
                        agent=self.agent_label,
                        error=describe_exception(error),
                    )
                    continue
                self._binding = {
                    **self._binding,
                    "session_id": None,
                    "seen_through": record.message_id,
                }
                return
            break
        await self._start(resume=None)
        self._binding = {**self._binding, "session_id": None, "seen_through": None}

    async def _run_prompt(self, text: str, attached: list[ScratchResolvedRef]) -> PromptOutcome:
        client = self._client
        assert client is not None
        done: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._turn_done = done
        self._steered = []
        try:
            images = await self._image_blocks(attached)
            if images:

                async def message() -> Any:
                    yield {
                        "type": "user",
                        "message": {
                            "role": "user",
                            "content": [{"type": "text", "text": text}, *images],
                        },
                        "parent_tool_use_id": None,
                    }

                await client.query(message())
            else:
                await client.query(text)
            try:
                result = await done
            except asyncio.CancelledError:
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(
                        asyncio.shield(self._interrupt(client)), INTERRUPT_GRACE_SECONDS
                    )
                raise
        except asyncio.CancelledError:
            raise
        except Exception as error:
            self._invalidated = True
            return PromptOutcome(reason="error", error=_sanitize_error_for_history(str(error)))
        finally:
            self._turn_done = None
            self._steered = []
            self._held_result = None
            if self._wake_timer is not None:
                self._wake_timer.cancel()
                self._wake_timer = None
        projection = self._projection
        if isinstance(projection, AgentSdkTurnProjection):
            self._last_uuid = projection.last_message_uuid or self._last_uuid
            self._last_user_uuid = projection.user_uuid
        with contextlib.suppress(Exception):
            await self._after_turn(client)
        return self._outcome(result)

    def _note_compaction(self, message: Any) -> None:
        """The agent compacted its context: on /compact, or by itself mid-turn."""
        details = ((getattr(message, "data", None) or {}).get("compact_metadata")) or {}
        tokens = details.get("pre_tokens")
        self._compacted_from = tokens if isinstance(tokens, int) else None
        if self._projection is not None:
            self._compacted_in_turn.append(self._compacted_from)

    async def _compact_session(self) -> int | None:
        """``/compact``, as typed into the agent; it answers with a result like a turn."""
        client = self._client
        assert client is not None
        done: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._turn_done, self._steered, self._compacted_from = done, [], None
        try:
            await client.query("/compact")
            result = await asyncio.wait_for(done, COMPACT_TIMEOUT_SECONDS)
        finally:
            self._turn_done = None
        if getattr(result, "is_error", False):
            raise RuntimeError(str(getattr(result, "result", "") or "The agent could not compact."))
        return self._compacted_from

    async def _interrupt(self, client: Any) -> None:
        """Stop the turn, and the sub-agents it moved to the background."""
        projection = self._projection
        if isinstance(projection, AgentSdkTurnProjection):
            for task_id in projection.background_tasks():
                with contextlib.suppress(Exception):
                    await client.stop_task(task_id)
        await client.interrupt()

    def _watch_wake(self, kind: str, *, settled: bool) -> None:
        """While the result is held: the agent answering ends the wait, else a timer does."""
        if kind in {"StreamEvent", "AssistantMessage"} and self._wake_timer is not None:
            self._wake_timer.cancel()
            self._wake_timer = None
        elif settled:
            self._wake_timer = asyncio.get_running_loop().call_later(
                WAKE_GRACE_SECONDS, self._end_held
            )

    def _end_held(self) -> None:
        """The agent did not wake to answer its sub-agents: the turn ends at its result."""
        self._wake_timer = None
        done, result = self._turn_done, self._held_result
        if done is not None and not done.done() and result is not None:
            done.set_result(result)

    async def _background_subagents(self, client: Any) -> None:
        """Move the turn's running sub-agents to the background, so a steer is taken now."""
        projection = self._projection
        if not isinstance(projection, AgentSdkTurnProjection):
            return

        async def move(tool_use_id: str) -> None:
            projection.background(tool_use_id)
            try:
                # The Python SDK has no method for it yet (TypeScript's ``backgroundTasks``).
                response = await client._query._send_control_request(
                    {"subtype": "background_tasks", "tool_use_id": tool_use_id},
                    timeout=BACKGROUND_MOVE_SECONDS,
                )
                moved = response.get("backgrounded", True) is not False
            except Exception as error:
                logger.info(
                    "agent_sdk_background_failed",
                    agent=self.agent_label,
                    error=describe_exception(error),
                )
                moved = False
            if not moved:
                for event in projection.foreground(tool_use_id):
                    await self._publish(event)

        await asyncio.gather(*(move(tool_use_id) for tool_use_id in projection.running_subagents()))

    def _end_unless_steered(self, done: asyncio.Future[Any], result: Any) -> None:
        """End the turn at this result if the agent never took what was steered."""
        if self._steered and not done.done():
            logger.info("agent_sdk_steering_not_taken", agent=self.agent_label)
            done.set_result(result)

    async def _steer(self, texts: list[str]) -> bool:
        """Send the steered messages into the running turn, as typing into the agent's own UI does.

        The agent takes them between steps; one sent as it finishes is answered
        as a next response, which the turn waits for (``_steered``).
        """
        client, done = self._client, self._turn_done
        if client is None or done is None or done.done():
            return False
        text = "\n\n".join(texts)
        await self._background_subagents(client)
        self._steered.append(text)
        try:
            await client.query(text)
        except Exception as error:
            self._steered.remove(text)
            logger.info(
                "agent_sdk_steer_failed", agent=self.agent_label, error=describe_exception(error)
            )
            return False
        return True

    @staticmethod
    async def _image_blocks(attached: list[ScratchResolvedRef]) -> list[dict[str, Any]]:
        blocks = []
        for ref in attached:
            media = getattr(ref.target, "media_type", None) or ""
            path = ref.local_path
            if media.startswith("image/") and path is not None and path.is_file():
                data = await asyncio.to_thread(path.read_bytes)
                blocks.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": media,
                            "data": base64.b64encode(data).decode("ascii"),
                        },
                    }
                )
        return blocks

    def _outcome(self, result: Any) -> PromptOutcome:
        terminal = getattr(result, "terminal_reason", None)
        if terminal in {"aborted_streaming", "aborted_tools"}:
            reason = "user_stopped" if self._stop_requested else "interrupted"
            return PromptOutcome(reason=reason, native_reason=terminal)
        if getattr(result, "is_error", False):
            message = getattr(result, "result", None) or "; ".join(
                getattr(result, "errors", None) or []
            )
            return PromptOutcome(
                reason="error",
                error=_sanitize_error_for_history(
                    message or f"{self.agent_label} stopped with an error"
                ),
                native_reason=terminal or getattr(result, "subtype", None),
            )
        if terminal == "max_turns":
            return PromptOutcome(reason="length", native_reason=terminal)
        return PromptOutcome(native_reason=terminal or getattr(result, "subtype", None))


def _prompt_text(message: Any) -> str | None:
    """A user message's text, when it is a prompt from Cairnly rather than tool results."""
    if getattr(message, "parent_tool_use_id", None):
        return None
    content = getattr(message, "content", None)
    if isinstance(content, str):
        return content
    blocks = content if isinstance(content, list) else []
    if any(type(block).__name__ == "ToolResultBlock" for block in blocks):
        return None
    return "".join(getattr(block, "text", "") for block in blocks) or None
