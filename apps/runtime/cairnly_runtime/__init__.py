"""Programmatic Cairnly runtime SDK.

The public entrypoint is the ``cairnly`` factory:

    from cairnly_runtime import cairnly

    with cairnly(workspace=".", mode="edit", model="...", api_key="...") as z:
        result = z.prompt("Review the current changes")
"""

from __future__ import annotations

from cairnly_runtime.client import CairnlyAgent, query, cairnly
from cairnly_runtime.harbor import CairnlyHarborAgent
from cairnly_runtime.sessions import (
    get_session_info,
    get_session_messages,
    list_sessions,
    rename_session,
    tag_session,
)
from cairnly_runtime.tools import (
    SdkMcpServerConfig,
    SdkMcpTool,
    create_sdk_mcp_server,
    tool,
)
from cairnly_runtime.types import (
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
    CairnlyAgentOptions,
    CairnlyApprovalError,
    CairnlyConfigurationError,
    CairnlyElicitationError,
    CairnlyMode,
    CairnlyPromptError,
    CairnlyProtocolError,
    CairnlyRuntimeError,
    CairnlySessionInfo,
    CairnlySessionMessage,
    CairnlyStructuredOutputError,
    CairnlyTimeoutError,
    CairnlyWorkerError,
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
    "CairnlyAgent",
    "CairnlyAgentOptions",
    "CairnlyApprovalError",
    "CairnlyConfigurationError",
    "CairnlyElicitationError",
    "CairnlyMode",
    "CairnlyPromptError",
    "CairnlyProtocolError",
    "CairnlyRuntimeError",
    "CairnlySessionInfo",
    "CairnlySessionMessage",
    "CairnlyStructuredOutputError",
    "CairnlyTimeoutError",
    "CairnlyWorkerError",
    "CairnlyHarborAgent",
    "create_sdk_mcp_server",
    "get_session_info",
    "get_session_messages",
    "list_sessions",
    "query",
    "rename_session",
    "tag_session",
    "tool",
    "cairnly",
]
