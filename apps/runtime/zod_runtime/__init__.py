"""Programmatic Zod runtime SDK.

The public entrypoint is the ``zod`` factory:

    from zod_runtime import zod

    with zod(workspace=".", mode="edit", model="...", api_key="...") as z:
        result = z.prompt("Review the current changes")
"""

from __future__ import annotations

from zod_runtime.client import ZodAgent, query, zod
from zod_runtime.harbor import ZodHarborAgent
from zod_runtime.sessions import (
    get_session_info,
    get_session_messages,
    list_sessions,
    rename_session,
    tag_session,
)
from zod_runtime.tools import (
    SdkMcpServerConfig,
    SdkMcpTool,
    create_sdk_mcp_server,
    tool,
)
from zod_runtime.types import (
    AssistantMessage,
    EventMessage,
    HookCallback,
    HookEvent,
    HookInput,
    HookMap,
    Message,
    PermissionCallback,
    PromptResult,
    ResultMessage,
    TextBlock,
    ToolPermissionDecision,
    ToolPermissionRequest,
    ZodAgentOptions,
    ZodApprovalError,
    ZodConfigurationError,
    ZodElicitationError,
    ZodMode,
    ZodPromptError,
    ZodProtocolError,
    ZodRuntimeError,
    ZodSessionInfo,
    ZodSessionMessage,
    ZodStructuredOutputError,
    ZodTimeoutError,
    ZodWorkerError,
)

__all__ = [
    "AssistantMessage",
    "EventMessage",
    "HookCallback",
    "HookEvent",
    "HookInput",
    "HookMap",
    "Message",
    "PermissionCallback",
    "PromptResult",
    "ResultMessage",
    "SdkMcpServerConfig",
    "SdkMcpTool",
    "TextBlock",
    "ToolPermissionDecision",
    "ToolPermissionRequest",
    "ZodAgent",
    "ZodAgentOptions",
    "ZodApprovalError",
    "ZodConfigurationError",
    "ZodElicitationError",
    "ZodMode",
    "ZodPromptError",
    "ZodProtocolError",
    "ZodRuntimeError",
    "ZodSessionInfo",
    "ZodSessionMessage",
    "ZodStructuredOutputError",
    "ZodTimeoutError",
    "ZodWorkerError",
    "ZodHarborAgent",
    "create_sdk_mcp_server",
    "get_session_info",
    "get_session_messages",
    "list_sessions",
    "query",
    "rename_session",
    "tag_session",
    "tool",
    "zod",
]
