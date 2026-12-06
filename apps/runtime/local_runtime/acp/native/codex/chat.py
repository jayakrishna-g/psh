"""A chat on Codex through ``codex app-server``.

One app-server process per chat, and one Codex thread per chat, saved in the
chat's metadata and resumed by id in a later process. The thread starts with
Cairnly's guidance as developer instructions and Cairnly's tools as dynamic tools;
both are fixed for a thread (a resumed thread keeps its tools), so a chat
whose tools changed starts a new thread and hands it the conversation.

Codex's requests are answered in Cairnly's own sheets: command and file-change
approvals through Cairnly's permission policy and the approval sheet, questions
(``item/tool/requestUserInput``, MCP elicitations) through the question sheet,
and Cairnly's tools in-process.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import secrets
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import structlog
from mcp import types
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.external import ExternalChatAgent, PromptOutcome, serving_tool_call
from local_runtime.acp.native.codex.client import CodexAppServer
from local_runtime.acp.native.codex.options import codex_options, turn_settings
from local_runtime.acp.native.codex.projection import CodexTurnProjection, shell_command
from local_runtime.acp.native.jsonrpc import METHOD_NOT_FOUND, JsonRpcError
from local_runtime.acp.options import HarnessOption
from local_runtime.acp.projection import TurnProjection
from local_runtime.acp.questions import form_content, form_questions
from local_runtime.acp.toolkit import ToolOutcome, CairnlyToolkit
from local_runtime.chat.history_records import _records_from_lines
from local_runtime.persistence.chat.chat_turns import _sanitize_error_for_history
from local_runtime.scratchpad.schema import ScratchResolvedRef

logger = structlog.get_logger(__name__)

# How long a stopped turn may take to wind down before the chat moves on.
INTERRUPT_GRACE_SECONDS = 5.0
# How long Codex may take to compact a thread.
COMPACT_TIMEOUT_SECONDS = 300.0


def dynamic_tool_output(outcome: ToolOutcome) -> dict[str, Any]:
    """A served Cairnly tool's result as Codex's ``DynamicToolCallResponse``."""
    items: list[dict[str, Any]] = []
    for block in outcome.content:
        if isinstance(block, types.TextContent):
            items.append({"type": "inputText", "text": block.text})
        elif isinstance(block, types.ImageContent):
            items.append(
                {"type": "inputImage", "imageUrl": f"data:{block.mime_type};base64,{block.data}"}
            )
    return {"success": not outcome.is_error, "contentItems": items}


class CodexChatAgent(ExternalChatAgent):
    """An external agent reached natively: Codex's app-server."""

    # A Codex thread forks back to any earlier turn, so edits and retries follow.
    history_modes = frozenset({"edit", "regenerate"})
    compacts = True

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._server: CodexAppServer | None = None
        self._thread_id: str | None = None
        self._models: list[dict[str, Any]] = []
        self._current_model: str | None = None
        # The running turn's id (once known) and the future its completion sets.
        self._turn_id: str | None = None
        self._turn_done: asyncio.Future[dict[str, Any]] | None = None
        # The last turn's id, saved with the reply so an edit can fork back to it.
        self._last_turn_id: str | None = None
        # What a new thread starts with (an edit back to the start needs one).
        self._thread_cwd: Path | None = None
        self._tools: list[dict[str, Any]] = []
        # Items started this turn, for approvals that name only the item.
        self._items: dict[str, dict[str, Any]] = {}

    # -- Connection ----------------------------------------------------------

    def _connected(self) -> bool:
        return self._server is not None and self._server.alive and self._thread_id is not None

    def _offer_tools(self, toolkit: CairnlyToolkit) -> bool:
        # Served in-process as dynamic tools once the thread starts.
        return True

    async def _disconnect(self) -> None:
        server, self._server = self._server, None
        self._thread_id = None
        if server is not None:
            await server.close()

    async def _connect(self, *, cwd: Path, fingerprint: str, owner: str) -> None:
        config = self._harnesses.native_config(self.harness_id, cwd=cwd)
        server = CodexAppServer(
            config, on_request=self._on_request, on_notification=self._on_notification
        )
        self._server = server
        await server.start()
        try:
            self._models = await server.models()
        except Exception as error:
            logger.info("codex_models_unavailable", error=describe_exception(error))
            self._models = []
        assert self._toolkit is not None
        tools = [
            {
                "type": "function",
                "name": spec.name,
                "description": spec.description,
                "inputSchema": spec.input_schema,
            }
            for spec in await self._toolkit.specs()
        ]
        # A thread's tools and instructions are fixed when it starts.
        setup = hashlib.sha256(
            json.dumps([tools, self._cairnly_guidance], sort_keys=True).encode()
        ).hexdigest()
        self._thread_cwd, self._tools = cwd, tools
        thread = await self._open_thread(cwd, fingerprint, owner, tools, setup)
        self._thread_id = str(thread["id"])
        prefs = self._composer_prefs
        self.options = codex_options(
            self._models,
            prefs.harness_options if prefs is not None else {},
            current_model=self._current_model,
        )

    async def _open_thread(
        self,
        cwd: Path,
        fingerprint: str,
        owner: str,
        tools: list[dict[str, Any]],
        setup: str,
    ) -> dict[str, Any]:
        assert self._server is not None
        binding = self._binding
        if binding.get("session_id") and (
            binding.get("fingerprint"),
            binding.get("owner"),
            binding.get("setup"),
        ) == (fingerprint, owner, setup):
            try:
                resumed = await self._server.resume_thread(
                    {
                        "threadId": binding["session_id"],
                        "cwd": str(cwd),
                        "developerInstructions": self._cairnly_guidance or None,
                    }
                )
                self._current_model = resumed.get("model")
                return resumed["thread"]
            except Exception as error:
                if not self._server.alive:
                    raise
                # Codex lost the thread: start a new one, handed the conversation.
                logger.info("codex_thread_resume_failed", error=describe_exception(error))
        started = await self._server.start_thread(
            {
                "cwd": str(cwd),
                "developerInstructions": self._cairnly_guidance or None,
                "dynamicTools": tools,
                "approvalPolicy": "on-request",
                "sandbox": "workspace-write",
                "serviceName": "cairnly",
            }
        )
        self._current_model = started.get("model")
        thread = started["thread"]
        # A new thread has seen none of the conversation.
        self._binding = {
            "session_id": str(thread["id"]),
            "fingerprint": fingerprint,
            "owner": owner,
            "setup": setup,
        }
        await self._save_binding()
        return thread

    # -- Codex's notifications and requests ---------------------------------

    def _ours(self, params: dict[str, Any]) -> bool:
        thread = params.get("threadId")
        return thread is None or thread == self._thread_id

    async def _on_notification(self, method: str, params: dict[str, Any]) -> None:
        projection = self._projection
        if not self._ours(params):
            # One of Codex's own sub-agents, working in a thread of its own.
            thread = str(params.get("threadId"))
            if isinstance(projection, CodexTurnProjection) and thread in projection.children:
                for event in projection.child_notify(thread, method, params):
                    await self._publish(event)
            return
        if method == "item/started" and isinstance(params.get("item"), dict):
            item = params["item"]
            self._items[str(item.get("id"))] = item
        if method == "turn/started" and self._turn_done is not None and self._turn_id is None:
            # A turn Codex starts itself (compaction): the one to wait for.
            self._turn_id = (params.get("turn") or {}).get("id")
        if (
            method == "item/started"
            and (params.get("item") or {}).get("type") == "contextCompaction"
        ):
            if self._projection is not None:
                self._compacted_in_turn.append(None)
        if method == "item/completed" and (params.get("item") or {}).get("type") == "plan":
            # The plan Codex proposes in its Plan mode: Cairnly's plan card.
            text = str(params["item"].get("text") or "")
            if text.strip():
                await self._show_plan(text)
        if isinstance(projection, CodexTurnProjection):
            for event in projection.notify(method, params):
                await self._publish(event)
        if method == "turn/completed":
            done = self._turn_done
            turn = params.get("turn") or {}
            if done is not None and not done.done() and turn.get("id") in (None, self._turn_id):
                done.set_result(turn)

    async def _on_request(self, method: str, params: dict[str, Any]) -> Any:
        if method == "item/tool/call":
            return await self._serve_tool(params)
        if method == "item/commandExecution/requestApproval":
            return {"decision": await self._approve_command(params)}
        if method == "item/fileChange/requestApproval":
            return {"decision": await self._approve_file_change(params)}
        if method == "item/permissions/requestApproval":
            return await self._approve_permissions(params)
        if method == "item/tool/requestUserInput":
            return await self._answer_user_input(params)
        if method == "mcpServer/elicitation/request":
            return await self._answer_elicitation(params)
        raise JsonRpcError(METHOD_NOT_FOUND, f"Cairnly does not handle {method}")

    async def _serve_tool(self, params: dict[str, Any]) -> dict[str, Any]:
        assert self._toolkit is not None
        arguments = params.get("arguments")
        # The sub-agent reports into this call's card.
        token = serving_tool_call.set(str(params.get("callId") or ""))
        try:
            outcome = await self._toolkit.call(
                str(params.get("tool")), arguments if isinstance(arguments, dict) else {}
            )
        finally:
            serving_tool_call.reset(token)
        return dynamic_tool_output(outcome)

    def _card(self, item_id: str) -> str:
        projection = self._projection
        return projection.call_id(item_id) if projection is not None else item_id

    @staticmethod
    def _decision(allowed: bool | None) -> str:
        return "cancel" if allowed is None else "accept" if allowed else "decline"

    async def _approve_command(self, params: dict[str, Any]) -> str:
        command = shell_command(str(params.get("command") or ""))
        allowed = await self._authorize(
            {"kind": "execute", "title": command, "raw_input": {"command": command}},
            call_id=self._card(str(params.get("itemId"))),
            title=command or "Run command",
            args={"command": command, "cwd": params.get("cwd")},
            view=("execute", {"command": command}),
            reason=params.get("reason"),
        )
        return self._decision(allowed)

    async def _approve_file_change(self, params: dict[str, Any]) -> str:
        item = self._items.get(str(params.get("itemId"))) or {}
        paths = [
            str(change.get("path"))
            for change in item.get("changes") or []
            if isinstance(change, dict) and change.get("path")
        ]
        allowed = await self._authorize(
            {"kind": "edit", "locations": [{"path": path} for path in paths]},
            call_id=self._card(str(params.get("itemId"))),
            title="Edit " + ", ".join(Path(path).name for path in paths) if paths else "Edit files",
            args={"paths": paths},
            reason=params.get("reason"),
        )
        return self._decision(allowed)

    async def _approve_permissions(self, params: dict[str, Any]) -> dict[str, Any]:
        """Extra access for this turn (more folders, the network): asked every time."""
        requested = params.get("permissions") or {}
        allowed = await self._authorize(
            {"kind": "other", "title": "Grant permissions"},
            call_id=self._card(str(params.get("itemId"))),
            title="Grant Codex more access",
            args={"permissions": requested},
            reason=params.get("reason"),
        )
        return {"permissions": requested if allowed else {}, "scope": "turn"}

    async def _answer_user_input(self, params: dict[str, Any]) -> dict[str, Any]:
        raw = [question for question in params.get("questions") or [] if isinstance(question, dict)]
        questions = [
            {
                "question": str(question.get("question") or question.get("header") or ""),
                **(
                    {"options": [str(option.get("label")) for option in question["options"]]}
                    if question.get("options")
                    else {}
                ),
            }
            for question in raw
        ]
        projection = self._projection
        if not questions or projection is None:
            return {"answers": {}}
        answers = await self.ask_user(questions, projection.call_id(str(params.get("itemId"))))
        if answers is None:
            return {"answers": {}}
        return {
            "answers": {
                str(question.get("id")): {"answers": [answer]}
                for question, answer in zip(raw, answers, strict=False)
            }
        }

    async def _answer_elicitation(self, params: dict[str, Any]) -> dict[str, Any]:
        """A form from one of Codex's MCP servers, asked in Cairnly's question sheet."""
        schema = params.get("requestedSchema")
        projection = self._projection
        if projection is None or not isinstance(schema, dict):
            return {"action": "decline"}
        questions, fields = form_questions(str(params.get("message") or ""), schema)
        if not questions:
            return {"action": "decline"}
        answers = await self.ask_user(questions, projection.call_id(f"ask:{secrets.token_hex(4)}"))
        if answers is None:
            return {"action": "cancel"}
        return {"action": "accept", "content": form_content(fields, answers)}

    def options_for(self, picks: Mapping[str, str | bool]) -> list[HarnessOption] | None:
        if not self._models:
            return None
        return codex_options(self._models, dict(picks), current_model=self._current_model)

    # -- Turns ---------------------------------------------------------------

    async def _apply_options(self) -> None:
        """Codex takes the model, effort and mode with each turn."""
        self.options = codex_options(
            self._models, self._wanted_picks(), current_model=self._current_model
        )
        self._note_applied_mode()

    def _new_projection(self, turn_id: str) -> TurnProjection:
        self._items = {}
        return CodexTurnProjection(turn_id)

    def _session_id(self) -> str | None:
        return self._thread_id

    async def _steer(self, texts: list[str]) -> bool:
        """Add the steered messages to the running turn (``turn/steer``)."""
        server, thread_id, turn_id = self._server, self._thread_id, self._turn_id
        if server is None or thread_id is None or turn_id is None:
            return False
        try:
            await server.request(
                "turn/steer",
                {
                    "threadId": thread_id,
                    "expectedTurnId": turn_id,
                    "input": [
                        {"type": "text", "text": text, "text_elements": []} for text in texts
                    ],
                },
            )
        except Exception as error:
            # The turn ended meanwhile: the messages wait for the next one.
            logger.info("codex_steer_failed", error=describe_exception(error))
            return False
        return True

    def _execution_details(self) -> dict[str, Any]:
        return {"turn_id": self._last_turn_id} if self._last_turn_id else {}

    async def _rewind(self, before_message_id: str) -> None:
        """Fork the thread back to the last Codex turn before this user message.

        The fork keeps that turn and everything before it; the chat moves to
        the new thread, and the original stays as it was. A fork carries its
        turns, so the turn may have been recorded in an earlier thread of the
        chat's. With no earlier Codex turn (the edited message opened the
        chat), or one Codex cannot fork at (a thread from before the chat's
        tools changed), the chat starts a new thread, handed what comes before.
        """
        server, thread_id = self._server, self._thread_id
        assert server is not None and thread_id is not None and self.workspace_id is not None
        lines = await self._message_store.read_ui_history(
            workspace_id=self.workspace_id, chat_id=self.chat_id
        )
        records = _records_from_lines(lines, chat_id=self.chat_id)
        cut = next(
            (i for i, record in enumerate(records) if record.message_id == before_message_id),
            len(records),
        )
        earlier = None
        for record in reversed(records[:cut]):
            execution = (record.metadata or {}).get("execution") or {}
            if (
                record.role == "assistant"
                and execution.get("harness_id") == self.harness_id
                and execution.get("turn_id")
            ):
                earlier = record, str(execution["turn_id"])
                break
        cwd = str(self._thread_cwd or "")
        forked_id = None
        if earlier is not None:
            record, turn_id = earlier
            try:
                forked = await server.request(
                    "thread/fork",
                    {
                        "threadId": thread_id,
                        "lastTurnId": turn_id,
                        "cwd": cwd,
                        "developerInstructions": self._cairnly_guidance or None,
                    },
                )
                forked_id = str((forked or {})["thread"]["id"])
            except Exception as error:
                if not server.alive:
                    raise
                logger.info("codex_thread_fork_failed", error=describe_exception(error))
        if forked_id is not None and earlier is not None:
            self._thread_id = forked_id
            seen_through = earlier[0].message_id
        else:
            started = await server.start_thread(
                {
                    "cwd": cwd,
                    "developerInstructions": self._cairnly_guidance or None,
                    "dynamicTools": self._tools,
                    "approvalPolicy": "on-request",
                    "sandbox": "workspace-write",
                    "serviceName": "cairnly",
                }
            )
            self._thread_id = str(started["thread"]["id"])
            seen_through = None
        self._binding = {
            **self._binding,
            "session_id": self._thread_id,
            "seen_through": seen_through,
        }
        await self._save_binding()

    def _guidance_in_session(self) -> bool:
        # Developer instructions when the thread starts.
        return True

    async def _run_prompt(self, text: str, attached: list[ScratchResolvedRef]) -> PromptOutcome:
        server, thread_id = self._server, self._thread_id
        assert server is not None and thread_id is not None
        items: list[dict[str, Any]] = [{"type": "text", "text": text, "text_elements": []}]
        for ref in attached:
            media = getattr(ref.target, "media_type", None) or ""
            if media.startswith("image/") and ref.local_path is not None:
                items.append({"type": "localImage", "path": str(ref.local_path)})
        done: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._turn_done, self._turn_id = done, None
        try:
            try:
                started = await server.start_turn(
                    {"threadId": thread_id, "input": items, **turn_settings(self.options)}
                )
            except Exception as error:
                if not server.alive:
                    self._invalidated = True
                return PromptOutcome(reason="error", error=_sanitize_error_for_history(str(error)))
            self._turn_id = (started.get("turn") or {}).get("id")
            self._last_turn_id = self._turn_id
            try:
                turn = await done
            except asyncio.CancelledError:
                await self._interrupt(server, thread_id)
                raise
        finally:
            self._turn_done = None
        return self._outcome(turn)

    async def _compact_session(self) -> int | None:
        """``thread/compact/start``: Codex compacts the thread in a turn of its own."""
        server, thread_id = self._server, self._thread_id
        assert server is not None and thread_id is not None
        done: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._turn_done, self._turn_id = done, None
        try:
            await server.request("thread/compact/start", {"threadId": thread_id})
            turn = await asyncio.wait_for(done, COMPACT_TIMEOUT_SECONDS)
        finally:
            self._turn_done = None
        if turn.get("status") != "completed":
            raise RuntimeError(self._outcome(turn).error or "Codex could not compact the thread.")
        return None

    async def _interrupt(self, server: CodexAppServer, thread_id: str) -> None:
        turn_id = self._turn_id
        if turn_id is None or not server.alive:
            return
        with contextlib.suppress(Exception):
            await asyncio.wait_for(
                asyncio.shield(server.interrupt_turn(thread_id, turn_id)), INTERRUPT_GRACE_SECONDS
            )

    def _outcome(self, turn: dict[str, Any]) -> PromptOutcome:
        status = turn.get("status")
        if status == "completed":
            return PromptOutcome(native_reason=status)
        if status == "interrupted":
            reason = "user_stopped" if self._stop_requested else "interrupted"
            return PromptOutcome(reason=reason, native_reason=status)
        error = turn.get("error") or {}
        message = error.get("message") if isinstance(error, dict) else None
        return PromptOutcome(
            reason="error",
            error=_sanitize_error_for_history(str(message or f"Codex stopped: {status}")),
            native_reason=str(status),
        )
