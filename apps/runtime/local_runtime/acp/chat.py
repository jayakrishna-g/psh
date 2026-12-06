"""A chat on an ACP agent: the ACP side of :class:`~local_runtime.acp.external.ExternalChatAgent`.

The agent runs as an ACP process (:class:`~local_runtime.acp.client.AcpClient`)
with one session per chat, saved in the chat's metadata so a later process
loads it. Cairnly's tools reach it as the ``cairnly`` MCP server
(:mod:`~local_runtime.acp.tool_bridge`); its updates, permission requests and
form elicitations become Cairnly's stream events, approvals and questions.
"""

from __future__ import annotations

import secrets
from pathlib import Path
from typing import Any

import structlog
from acp.helpers import text_block
from acp.schema import (
    AvailableCommandsUpdate,
    ClientCapabilities,
    ConfigOptionUpdate,
    CurrentModeUpdate,
    HttpMcpServer,
    RequestPermissionRequest,
    RequestPermissionResponse,
    SessionNotification,
)
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.attachments import image_blocks
from local_runtime.acp.client import AcpClient, AcpSession
from local_runtime.acp.external import (
    LEGACY_SESSION_KEY,
    SESSIONS_KEY,
    ExternalChatAgent,
    PromptOutcome,
    session_bindings,
)
from local_runtime.acp.external_tools import (
    ASK_USER_QUESTION,
    ASK_USER_QUESTION_DESCRIPTION,
    cairnly_skill_directories,
)
from local_runtime.acp.options import (
    SESSION_MODE_OPTION_ID,
    harness_commands,
    harness_options,
    pending_changes,
    with_current_mode,
)
from local_runtime.acp.projection import AcpTurnProjection, TurnProjection, bridge_tool_name
from local_runtime.acp.questions import form_content, form_questions
from local_runtime.acp.registry import HarnessRegistry
from local_runtime.acp.tool_bridge import AcpToolBridge
from local_runtime.acp.toolkit import CairnlyToolkit
from local_runtime.chat.services import ChatServices
from local_runtime.persistence.chat.chat_turns import _sanitize_error_for_history
from local_runtime.scratchpad.schema import ScratchResolvedRef

__all__ = [
    "ASK_USER_QUESTION",
    "ASK_USER_QUESTION_DESCRIPTION",
    "LEGACY_SESSION_KEY",
    "SESSIONS_KEY",
    "AcpChatAgent",
    "session_bindings",
    "cairnly_skill_directories",
]

logger = structlog.get_logger(__name__)

# Guidance longer than this stays in the prompt: Windows caps a command line
# at 32,767 characters.
SYSTEM_PROMPT_ARG_MAX_CHARS = 24_000


class AcpChatAgent(ExternalChatAgent):
    """An external agent reached over ACP."""

    def __init__(
        self,
        *,
        harness_id: str,
        harnesses: HarnessRegistry,
        chat_id: str,
        services: ChatServices,
        tool_bridge: AcpToolBridge | None = None,
    ) -> None:
        super().__init__(
            harness_id=harness_id, harnesses=harnesses, chat_id=chat_id, services=services
        )
        self._tool_bridge = tool_bridge
        self._acp_client: AcpClient | None = None
        self._acp_session_id: str | None = None
        self._tool_server: HttpMcpServer | None = None
        # Whether the guidance went in the agent's launch flags, not its prompts.
        self._guidance_launched = False

    # -- Connection ----------------------------------------------------------

    def _connected(self) -> bool:
        return self._acp_client is not None and self._acp_client.connected

    def _offer_tools(self, toolkit: CairnlyToolkit) -> bool:
        self._tool_server = self._tool_bridge.grant(toolkit) if self._tool_bridge else None
        return self._tool_server is not None

    async def _disconnect(self) -> None:
        client, self._acp_client = self._acp_client, None
        server, self._tool_server = self._tool_server, None
        if self._tool_bridge is not None:
            self._tool_bridge.revoke(server)
        if client is not None:
            await client.close()

    async def _connect(self, *, cwd: Path, fingerprint: str, owner: str) -> None:
        config = self._harnesses.resolve(self.harness_id, cwd=cwd)
        # Flags are fixed per process: changed guidance comes with a rebuild,
        # which restarts the agent and loads the bound session.
        flag = config.system_prompt_arg
        self._guidance_launched = bool(
            flag and self._cairnly_guidance and len(self._cairnly_guidance) <= SYSTEM_PROMPT_ARG_MAX_CHARS
        )
        if flag and self._guidance_launched:
            config = config.model_copy(update={"args": (*config.args, flag, self._cairnly_guidance)})
        client = AcpClient(
            config,
            on_update=self._on_update,
            on_permission=self._on_permission,
            on_elicitation=self._on_elicitation,
            # Forms are how agents ask the user (Claude's AskUserQuestion).
            client_capabilities=ClientCapabilities.model_validate({"elicitation": {"form": {}}}),
        )
        self._acp_client = client
        await client.__aenter__()
        session = await self._open_session(client, cwd, fingerprint, owner)
        self._acp_session_id = session.session_id
        self.options = harness_options(session.setup)

    async def _open_session(
        self, client: AcpClient, cwd: Path, fingerprint: str, owner: str
    ) -> AcpSession:
        servers: list[Any] = []
        if self._tool_server is not None:
            capabilities = client.initialize_result.agent_capabilities
            mcp = capabilities.mcp_capabilities if capabilities is not None else None
            # HTTP when the agent offers it; otherwise stdio, which every ACP
            # agent must run, through a relay to the same grant.
            http = mcp is not None and bool(mcp.http)
            servers.append(
                self._tool_server if http else AcpToolBridge.over_stdio(self._tool_server)
            )
        binding = self._binding
        if binding.get("session_id") and (binding.get("fingerprint"), binding.get("owner")) == (
            fingerprint,
            owner,
        ):
            try:
                return await client.load_session(binding["session_id"], cwd, mcp_servers=servers)
            except Exception as error:
                if not client.connected:
                    raise
                # The agent forgot the session (or will not load it): start a
                # new one, which is handed the whole conversation.
                logger.info("acp_session_load_failed", error=describe_exception(error))
        session = await client.new_session(cwd, mcp_servers=servers)
        self._binding = {
            "session_id": session.session_id,
            "fingerprint": fingerprint,
            "owner": owner,
        }
        await self._save_binding()
        return session

    # -- The agent's updates and requests -----------------------------------

    async def _on_update(self, notice: SessionNotification) -> None:
        update = notice.update
        if isinstance(update, AvailableCommandsUpdate):
            self.commands = harness_commands(update)
        elif isinstance(update, ConfigOptionUpdate):
            self.options = harness_options(update.model_dump(mode="json", by_alias=True)) + [
                option for option in self.options if option.id == SESSION_MODE_OPTION_ID
            ]
        elif isinstance(update, CurrentModeUpdate):
            self.options = with_current_mode(self.options, update.current_mode_id)
        projection = self._projection
        if not isinstance(projection, AcpTurnProjection):
            return
        for event in projection.update(notice):
            await self._publish(event)

    @staticmethod
    def _choose(request: RequestPermissionRequest, kind: str) -> RequestPermissionResponse:
        options = [option for option in request.options if option.kind == kind]
        if len(options) != 1:
            # ``cancelled`` means the turn was cancelled; only send it with no
            # unambiguous one-time option, never a persistent ``*_always`` rule.
            return RequestPermissionResponse.model_validate({"outcome": {"outcome": "cancelled"}})
        return RequestPermissionResponse.model_validate(
            {"outcome": {"outcome": "selected", "optionId": options[0].option_id}}
        )

    async def _on_permission(self, request: RequestPermissionRequest) -> RequestPermissionResponse:
        cancelled = RequestPermissionResponse.model_validate({"outcome": {"outcome": "cancelled"}})
        projection = self._projection
        if not isinstance(projection, AcpTurnProjection):
            return cancelled
        fields = request.tool_call.model_dump(mode="json", exclude_none=True)

        async def show_card() -> None:
            for event in projection.tool(request.tool_call):
                await self._publish(event)

        allowed = await self._authorize(
            fields,
            call_id=projection.call_id(request.tool_call.tool_call_id),
            title=request.tool_call.title or "Agent tool",
            args=request.tool_call.raw_input or {},
            bridged=bridge_tool_name(fields),
            before_asking=show_card,
        )
        if allowed is None:
            return cancelled
        return self._choose(request, "allow_once" if allowed else "reject_once")

    async def _on_elicitation(
        self, session_id: str, message: str, schema: dict[str, Any], tool_call_id: str | None
    ) -> dict[str, Any]:
        """The agent's own questions (Claude's AskUserQuestion): asked in Cairnly's sheet."""
        projection = self._projection
        if projection is None or self._non_interactive:
            return {"action": "decline"}
        questions, fields = form_questions(message, schema)
        if not questions:
            return {"action": "decline"}
        call_id = projection.call_id(tool_call_id or f"ask:{secrets.token_hex(4)}")
        answers = await self.ask_user(questions, call_id)
        if answers is None:
            return {"action": "cancel"}
        return {"action": "accept", "content": form_content(fields, answers)}

    async def _subagent_card(
        self, projection: TurnProjection, description: str, prompt: str
    ) -> tuple[str | None, list[dict[str, Any]]]:
        # The call reached the MCP server: find the agent's card for it.
        if not isinstance(projection, AcpTurnProjection):
            return None, []
        served = projection.served("subagent", {"description": description, "prompt": prompt})
        return projection.card_for(served) if served is not None else (None, [])

    # -- Turns ---------------------------------------------------------------

    async def _apply_options(self) -> None:
        """Bring the session's model, mode and other settings to the chat's picks."""
        client, session_id = self._acp_client, self._acp_session_id
        assert client is not None and session_id is not None
        for option, value in pending_changes(self.options, self._wanted_picks()):
            try:
                if option.id == SESSION_MODE_OPTION_ID:
                    await client.set_mode(session_id, str(value))
                    self.options = with_current_mode(self.options, str(value))
                    continue
                response = await client.set_config_option(session_id, option.id, value)
            except Exception as error:
                raise ValueError(
                    f"{self.harness_id} did not accept {option.name} = {value}: "
                    f"{describe_exception(error)}"
                ) from error
            modes = [item for item in self.options if item.id == SESSION_MODE_OPTION_ID]
            self.options = harness_options(response) + modes
        self._note_applied_mode()

    def _new_projection(self, turn_id: str) -> TurnProjection:
        return AcpTurnProjection(turn_id)

    def _session_id(self) -> str | None:
        return self._acp_session_id

    def _guidance_in_session(self) -> bool:
        return self._guidance_launched

    async def _run_prompt(self, text: str, attached: list[ScratchResolvedRef]) -> PromptOutcome:
        client, session_id = self._acp_client, self._acp_session_id
        assert client is not None and session_id is not None
        blocks: list[Any] = [text_block(text)]
        capabilities = client.initialize_result.agent_capabilities
        prompts = capabilities.prompt_capabilities if capabilities is not None else None
        if attached and prompts is not None and prompts.image:
            blocks.extend(await image_blocks(attached))
        try:
            result = await client.prompt(session_id, blocks)
        except Exception as error:
            self._invalidated = True
            return PromptOutcome(reason="error", error=_sanitize_error_for_history(str(error)))
        native = result.stop_reason
        if native == "cancelled":
            reason = "user_stopped" if self._stop_requested else "interrupted"
            return PromptOutcome(reason=reason, native_reason=native)
        if native == "max_tokens":
            return PromptOutcome(reason="length", native_reason=native)
        if native != "end_turn":
            return PromptOutcome(
                reason="error", error=f"Agent stopped: {native}", native_reason=native
            )
        return PromptOutcome(native_reason=native)
