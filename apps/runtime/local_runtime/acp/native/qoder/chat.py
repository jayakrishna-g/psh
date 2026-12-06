"""A chat on Qoder through the user's own ``qodercli`` and Qoder's Agent SDK."""

from __future__ import annotations

import importlib
from types import ModuleType, SimpleNamespace
from typing import Any

import structlog
from mcp import types
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.native.agent_sdk.chat import AgentSdkChatAgent
from local_runtime.acp.native.agent_sdk.options import MODEL_OPTION, current, session_settings
from local_runtime.acp.native.agent_sdk.projection import AgentSdkTurnProjection
from local_runtime.acp.native.qoder import sdk
from local_runtime.acp.native.qoder.options import EFFORT_OPTION, context_window, qoder_options
from local_runtime.acp.options import HarnessOption
from local_runtime.acp.toolkit import ToolSpec, CairnlyToolkit

logger = structlog.get_logger(__name__)


class CairnlyToolsServer:
    """Cairnly's tools as the in-process server Qoder's SDK routes ``mcp_message`` to.

    The SDK reads only ``name``, ``version`` and two ``request_handlers``
    (keyed by ``mcp.types`` request classes, whose results it reads as
    ``.root.tools`` and ``.root.content``), so this stands in for the
    ``mcp<2`` server ``create_sdk_mcp_server`` would build.
    """

    name = "cairnly"
    version = "1.0.0"

    def __init__(self, toolkit: CairnlyToolkit, specs: list[ToolSpec]) -> None:
        self._toolkit = toolkit
        self._specs = specs
        self.request_handlers = {
            types.ListToolsRequest: self._list,
            types.CallToolRequest: self._call,
        }

    async def _list(self, request: Any) -> Any:
        tools = [
            SimpleNamespace(
                name=spec.name,
                description=spec.description,
                inputSchema=spec.input_schema,
                annotations=None,
                meta=None,
            )
            for spec in self._specs
        ]
        return SimpleNamespace(root=SimpleNamespace(tools=tools))

    async def _call(self, request: Any) -> Any:
        params = request.params
        outcome = await self._toolkit.call(params.name, dict(params.arguments or {}))
        content: list[Any] = []
        for block in outcome.content:
            if isinstance(block, types.TextContent):
                content.append(SimpleNamespace(type="text", text=block.text))
            elif isinstance(block, types.ImageContent):
                content.append(
                    SimpleNamespace(type="image", data=block.data, mimeType=block.mime_type)
                )
        return SimpleNamespace(root=SimpleNamespace(content=content, isError=outcome.is_error))


class QoderChatAgent(AgentSdkChatAgent):
    """An external agent reached natively: the user's Qoder CLI."""

    agent_label = "Qoder"
    system_prompt_preset = "qodercli"

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._sdk: ModuleType | None = None

    async def _connect(self, *, cwd: Any, fingerprint: str, owner: str) -> None:
        adapter = self._harnesses.adapter_for(self.harness_id)
        assert adapter is not None  # the factory made this chat for a Qoder agent
        self._sdk = await sdk.ensure(adapter.data_dir)
        await super()._connect(cwd=cwd, fingerprint=fingerprint, owner=owner)

    @property
    def _qoder(self) -> ModuleType:
        assert self._sdk is not None
        return self._sdk

    def _new_client(self, **fields: Any) -> Any:
        options = self._qoder.QoderAgentOptions(
            **fields,
            auth=cli_login(self._qoder),
            resolve_model=self._model_policy,
        )
        return self._qoder.QoderSDKClient(options=options)

    def _model_policy(self, context: Any) -> dict[str, Any] | None:
        """Before each of the chat's own requests: the picked effort, read when asked.

        Read live, so a new effort applies to the next request without a
        restart; other requests (titles, compaction) keep Qoder's own choice.
        """
        effort = current(self.options, EFFORT_OPTION)
        if (context or {}).get("purpose") != "main" or not isinstance(effort, str):
            return None
        return {"parameters": {"reasoningEffort": effort}}

    def _cairnly_server(self, specs: list[ToolSpec]) -> Any:
        assert self._toolkit is not None
        return {"type": "sdk", "name": "cairnly", "instance": CairnlyToolsServer(self._toolkit, specs)}

    def _allow(
        self, *, updated_input: dict[str, Any] | None = None, mode: str | None = None
    ) -> Any:
        if mode is not None:
            return self._qoder.PermissionResultAllow(
                updated_permissions=[
                    self._qoder.PermissionUpdate(type="setMode", mode=mode, destination="session")
                ]
            )
        return self._qoder.PermissionResultAllow(updated_input=updated_input)

    def _deny(self, message: str, *, interrupt: bool = False) -> Any:
        return self._qoder.PermissionResultDeny(message=message, interrupt=interrupt)

    def _options_for(
        self, models: list[dict[str, Any]], picks: Any, *, current_mode: str | None
    ) -> list[HarnessOption]:
        return qoder_options(models, picks, current_mode=current_mode)

    def _launch_settings(self, options: list[HarnessOption]) -> dict[str, Any]:
        return session_settings(options)

    async def _rewind(self, before_message_id: str) -> None:
        """Rewind the session to just before this message's turn, as Qoder's own rewind does.

        Qoder resumes only at uuids it saved, not the ones it streams, so
        edit and retry name the turn by its replayed prompt (``user_uuid``)
        instead of forking at a reply. Without one, a new session, handed the
        conversation.
        """
        records, cut = await self._history_until(before_message_id)
        target = next(
            (
                execution["user_uuid"]
                for record in records[cut:]
                if (execution := self._ran_here(record)) and execution.get("user_uuid")
            ),
            None,
        )
        session = self._binding.get("session_id")
        if target and session:
            try:
                if not self._connected():
                    await self._start(resume=session)
                result = await self._client.rewind(target, scope="conversation")
                if (result or {}).get("status") == "success":
                    self._binding = {
                        **self._binding,
                        "seen_through": records[cut - 1].message_id if cut else None,
                    }
                    return
                logger.info("qoder_rewind_refused", result=result)
            except Exception as error:
                logger.info("qoder_rewind_failed", error=describe_exception(error))
        await self._start(resume=None)
        self._binding = {**self._binding, "session_id": None, "seen_through": None}

    async def _after_turn(self, client: Any) -> None:
        # Qoder's results carry no token counts; it reports the context in use on request.
        usage = await client.get_context_usage() or {}
        percent = (usage.get("contextWindow") or {}).get("usedPercentage")
        window = context_window(self._models, current(self.options, MODEL_OPTION))
        projection = self._projection
        if not isinstance(percent, int | float) or not window:
            return
        if isinstance(projection, AgentSdkTurnProjection):
            for event in projection.usage_event(round(window * percent / 100), window):
                await self._publish(event)


def cli_login(module: ModuleType) -> Any:
    """Qoder's "use the CLI's own login" auth option: Cairnly holds no Qoder credentials."""
    return importlib.import_module(f"{module.__name__}.auth").qodercli_auth()
