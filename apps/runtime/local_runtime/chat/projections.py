"""Pure chat summary projection for HTTP responses."""

from __future__ import annotations

from typing import Any

from cairnly_sdk.chat import Chat

from local_runtime.composer import normalize_composer_preferences
from local_runtime.schemas.chat import ChatSummary
from local_runtime.schemas.common import ClientContext, LocalToolSummary


def _summary_from_chat(
    chat: Chat,
    *,
    workspace_id: str | None = None,
    workspace_root: str | None = None,
    live_agent: Any | None = None,
    cumulative_usage: dict[str, int] | None = None,
    context_tokens_estimate: int | None = None,
    pending_plan_slug: str | None = None,
) -> ChatSummary:
    extra = dict(chat.extra or {})
    composer_preferences = normalize_composer_preferences(chat.metadata.get("composer_preferences"))
    client_context = ClientContext.model_validate(extra.get("client_context") or {})

    tool_count = 0
    local_tools: list[LocalToolSummary] = []
    warnings: list[str] = []
    # Running background tasks are in-memory on the live agent's backend, so a
    # reopened chat shows the true count only while the agent is resident.
    background_task_count = (
        live_agent.running_background_count()
        if live_agent is not None and hasattr(live_agent, "running_background_count")
        else 0
    )
    if live_agent is not None and getattr(live_agent, "workspace", None) is not None:
        ws = live_agent.workspace
        # Per-chat disabled config-pool servers are omitted from this chat's
        # resolved tool listing so the composer reflects what the agent build
        # actually gets (mcp_toolsets applies the same set).
        disabled_aliases = set(composer_preferences.disabled_mcp_server_ids)
        tool_count = ws.tool_count(disabled_aliases)
        local_tools = [LocalToolSummary.model_validate(t) for t in ws.get_tools(disabled_aliases)]
        warnings = list(getattr(ws, "warnings", []) or [])

    return ChatSummary(
        chat_id=chat.chat_id,
        title=chat.title,
        status=chat.status,
        is_pinned=chat.is_pinned,
        metadata=chat.metadata,
        extra=extra,
        composer_preferences=composer_preferences,
        client_context=client_context,
        workspace_id=workspace_id,
        workspace_root=workspace_root,
        model=composer_preferences.llm_id,
        tool_count=tool_count,
        local_tools=local_tools,
        warnings=warnings,
        cumulative_usage=cumulative_usage,
        context_tokens_estimate=context_tokens_estimate,
        background_task_count=background_task_count,
        pending_plan_slug=pending_plan_slug,
        created_at=chat.created_at,
        updated_at=chat.updated_at,
    )
