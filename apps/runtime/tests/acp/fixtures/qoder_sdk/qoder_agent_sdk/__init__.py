"""A stand-in for Qoder's Agent SDK in tests: Qoder's API over Anthropic's SDK.

Qoder's SDK is a fork of Anthropic's, and its license keeps it out of this
repository, so the tests pack this package as a source distribution and
install it as Cairnly installs Qoder's. Qoder's query layer calls an in-process
server's ``request_handlers`` itself; this does the same, serving them to
Anthropic's SDK as one of its own servers.
"""

from __future__ import annotations

from typing import Any

from claude_agent_sdk import (
    ClaudeAgentOptions,
    ClaudeSDKClient,
    PermissionResultAllow,
    PermissionResultDeny,
    PermissionUpdate,
    SdkMcpTool,
    create_sdk_mcp_server,
)
from mcp.types import CallToolRequest, CallToolRequestParams, ListToolsRequest

__all__ = [
    "POLICIES",
    "PermissionResultAllow",
    "PermissionResultDeny",
    "PermissionUpdate",
    "QoderAgentOptions",
    "QoderSDKClient",
]


# What the host's ``resolve_model`` answered before each prompt, as Qoder asks it.
POLICIES: list[Any] = []


class QoderAgentOptions:
    def __init__(self, *, auth: Any = None, resolve_model: Any = None, **fields: Any) -> None:
        if auth is None:
            # As Qoder's SDK: no auth option, no CLI.
            raise ValueError("The auth option is required when starting qodercli through the SDK")
        self.auth = auth
        self.resolve_model = resolve_model
        self.fields = fields


async def _served(name: str, instance: Any) -> Any:
    """An in-process server's handlers, called as Qoder's query layer calls them."""
    listed = await instance.request_handlers[ListToolsRequest](
        ListToolsRequest(method="tools/list")
    )

    def handler(tool_name: str) -> Any:
        async def call(arguments: dict[str, Any]) -> dict[str, Any]:
            request = CallToolRequest(
                method="tools/call",
                params=CallToolRequestParams(name=tool_name, arguments=arguments),
            )
            result = (await instance.request_handlers[CallToolRequest](request)).root
            content = [
                {"type": "text", "text": item.text}
                if item.type == "text"
                else {"type": "image", "data": item.data, "mimeType": item.mimeType}
                for item in result.content
            ]
            return {"content": content, "is_error": bool(getattr(result, "isError", False))}

        return call

    tools = [
        SdkMcpTool(
            name=tool.name,
            description=tool.description,
            input_schema=tool.inputSchema,
            handler=handler(tool.name),
        )
        for tool in listed.root.tools
    ]
    return create_sdk_mcp_server(name=name, tools=tools)


class QoderSDKClient:
    def __init__(self, options: QoderAgentOptions) -> None:
        self._options = options
        self._client: ClaudeSDKClient | None = None

    async def connect(self) -> None:
        fields = dict(self._options.fields)
        servers = {}
        for key, config in (fields.get("mcp_servers") or {}).items():
            sdk = isinstance(config, dict) and config.get("type") == "sdk"
            servers[key] = await _served(config["name"], config["instance"]) if sdk else config
        fields["mcp_servers"] = servers
        self._client = ClaudeSDKClient(options=ClaudeAgentOptions(**fields))
        await self._client.connect()

    async def query(self, prompt: Any, *args: Any, **kwargs: Any) -> None:
        # Qoder asks the host before each request of the chat's own.
        if self._options.resolve_model is not None:
            POLICIES.append(self._options.resolve_model({"purpose": "main"}))
        assert self._client is not None
        await self._client.query(prompt, *args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        # query, receive_messages, interrupt, set_model, get_server_info…: Claude's.
        return getattr(self._client, name)

    async def _control(self, request: dict[str, Any]) -> dict[str, Any]:
        assert self._client is not None and self._client._query is not None
        return await self._client._query._send_control_request(request)

    async def rewind(
        self, user_message_id: str, scope: str = "both", dry_run: bool = False
    ) -> dict[str, Any]:
        return await self._control(
            {
                "subtype": "rewind",
                "user_message_id": user_message_id,
                "scope": scope,
                "dry_run": dry_run,
            }
        )

    async def get_context_usage(self) -> dict[str, Any]:
        return await self._control({"subtype": "get_context_usage"})

    async def get_usage_info(self) -> dict[str, Any]:
        return await self._control({"subtype": "get_usage_info"})

    async def __aenter__(self) -> QoderSDKClient:
        await self.connect()
        return self

    async def __aexit__(self, *exc: object) -> None:
        if self._client is not None:
            await self._client.disconnect()
