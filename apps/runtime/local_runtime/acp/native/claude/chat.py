"""A chat on Claude through the user's own Claude Code CLI and Anthropic's Agent SDK."""

from __future__ import annotations

from functools import partial
from typing import Any, cast

from claude_agent_sdk import (
    ClaudeAgentOptions,
    ClaudeSDKClient,
    PermissionMode,
    PermissionResultAllow,
    PermissionResultDeny,
    PermissionUpdate,
    SdkMcpTool,
    create_sdk_mcp_server,
)

from local_runtime.acp.native.agent_sdk.chat import AgentSdkChatAgent, policy_fields
from local_runtime.acp.native.claude.options import claude_options, launch_settings
from local_runtime.acp.options import HarnessOption
from local_runtime.acp.toolkit import ToolSpec

__all__ = ["ClaudeChatAgent", "policy_fields"]


class ClaudeChatAgent(AgentSdkChatAgent):
    """An external agent reached natively: the user's Claude Code."""

    agent_label = "Claude"
    system_prompt_preset = "claude_code"

    def _new_client(self, **fields: Any) -> ClaudeSDKClient:
        return ClaudeSDKClient(options=ClaudeAgentOptions(**fields))

    def _cairnly_server(self, specs: list[ToolSpec]) -> Any:
        tools = [
            SdkMcpTool(
                name=spec.name,
                description=spec.description,
                input_schema=spec.input_schema,
                handler=partial(self._serve_tool, spec.name),
            )
            for spec in specs
        ]
        return create_sdk_mcp_server(name="cairnly", tools=tools)

    def _allow(
        self, *, updated_input: dict[str, Any] | None = None, mode: str | None = None
    ) -> PermissionResultAllow:
        if mode is not None:
            return PermissionResultAllow(
                updated_permissions=[
                    PermissionUpdate(
                        type="setMode", mode=cast("PermissionMode", mode), destination="session"
                    )
                ]
            )
        return PermissionResultAllow(updated_input=updated_input)

    def _deny(self, message: str, *, interrupt: bool = False) -> PermissionResultDeny:
        return PermissionResultDeny(message=message, interrupt=interrupt)

    def _options_for(
        self, models: list[dict[str, Any]], picks: Any, *, current_mode: str | None
    ) -> list[HarnessOption]:
        return claude_options(models, picks, current_mode=current_mode)

    def _launch_settings(self, options: list[HarnessOption]) -> dict[str, Any]:
        return launch_settings(options)
