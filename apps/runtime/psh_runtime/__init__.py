"""Programmatic psh runtime SDK.

The public entrypoint is the ``psh`` factory:

    from psh_runtime import psh

    with psh(workspace=".", mode="edit", model="...", api_key="...") as z:
        result = z.prompt("Review the current changes")
"""

from __future__ import annotations

from psh_runtime.client import PshAgent, query, psh
from psh_runtime.harbor import PshHarborAgent
from psh_runtime.sessions import (
    get_session_info,
    get_session_messages,
    list_sessions,
    rename_session,
    tag_session,
)
from psh_runtime.tools import (
    SdkMcpServerConfig,
    SdkMcpTool,
    create_sdk_mcp_server,
    tool,
)
from psh_runtime.types import (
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
    PshAgentOptions,
    PshApprovalError,
    PshConfigurationError,
    PshElicitationError,
    PshMode,
    PshPromptError,
    PshProtocolError,
    PshRuntimeError,
    PshSessionInfo,
    PshSessionMessage,
    PshStructuredOutputError,
    PshTimeoutError,
    PshWorkerError,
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
    "PshAgent",
    "PshAgentOptions",
    "PshApprovalError",
    "PshConfigurationError",
    "PshElicitationError",
    "PshMode",
    "PshPromptError",
    "PshProtocolError",
    "PshRuntimeError",
    "PshSessionInfo",
    "PshSessionMessage",
    "PshStructuredOutputError",
    "PshTimeoutError",
    "PshWorkerError",
    "PshHarborAgent",
    "create_sdk_mcp_server",
    "get_session_info",
    "get_session_messages",
    "list_sessions",
    "query",
    "rename_session",
    "tag_session",
    "tool",
    "psh",
]
