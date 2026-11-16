"""What fills a chat's context, from what its segment keeps.

Every context update the chat makes stores the size of the next request and
the chat's ``ContextTokenLedger.snapshot``: the instructions and tool
definitions by source, and the provider calibration. The conversation is the
rest of the size.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from local_runtime.harness.context_tokens import ContextTokenLedger
from local_runtime.schemas.chat import (
    ChatContextBreakdown,
    ChatContextCategory,
    ChatContextMcpServer,
)


def describe_chat_context(info: Mapping[str, Any] | None) -> ChatContextBreakdown:
    """The breakdown of a segment's ``context_info``, or an empty one."""
    if not info:
        return ChatContextBreakdown()
    used = _count(info.get("tokens"))
    window = _count(info.get("context_window")) or None
    snapshot = info.get("breakdown")
    ledger = ContextTokenLedger()
    ledger.restore(snapshot)
    overhead = ledger.overhead
    if overhead is None or not isinstance(snapshot, Mapping):
        return ChatContextBreakdown(
            context_window=window,
            used_tokens=used,
            categories=[ChatContextCategory(id="messages", tokens=used)],
        )

    servers = [
        ChatContextMcpServer(server=server.server, tools=server.tools, tokens=ledger.scale(server.tokens))
        for server in overhead.mcp_servers
    ]
    rows = [
        ChatContextCategory(
            id="system_tools", tokens=ledger.scale(overhead.system_tools), count=overhead.system_tool_count
        ),
        ChatContextCategory(
            id="mcp_tools",
            tokens=sum(server.tokens for server in servers),
            count=sum(server.tools for server in servers),
        ),
        ChatContextCategory(id="memory", tokens=ledger.scale(overhead.memory)),
        ChatContextCategory(id="system_prompt", tokens=ledger.scale(overhead.system_prompt)),
        ChatContextCategory(id="skills", tokens=ledger.scale(overhead.skills)),
        ChatContextCategory(id="mcp_instructions", tokens=ledger.scale(overhead.mcp_instructions)),
    ]
    rows = [row for row in rows if row.tokens > 0]
    messages = max(0, used - sum(row.tokens for row in rows))
    auto_compact = _count(snapshot.get("auto_compact_tokens")) or None
    return ChatContextBreakdown(
        context_window=window,
        used_tokens=max(used, sum(row.tokens for row in rows)),
        auto_compact_tokens=auto_compact,
        measured=True,
        request_tokens=ledger.request_tokens,
        cached_tokens=ledger.cached_tokens,
        categories=[ChatContextCategory(id="messages", tokens=messages), *rows],
        mcp_servers=servers,
    )


def _count(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0
