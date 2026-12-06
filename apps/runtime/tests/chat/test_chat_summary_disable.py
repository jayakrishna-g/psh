"""The chat summary's resolved tool listing honors per-chat disabled servers.

`_summary_from_chat` must pass the chat's `disabled_mcp_server_ids` into the
workspace facade so `local_tools` / `tool_count` reflect what THIS chat's
agent build actually gets (the composer dialog reads these back)."""

from __future__ import annotations

from types import SimpleNamespace

from local_runtime.chat.http_router import _summary_from_chat
from cairnly_sdk.chat import Chat


def _chat(disabled: list[str]) -> Chat:
    return Chat(
        chat_id="chat1",
        user_id="user1",
        title="t",
        status="active",
        is_pinned=False,
        metadata={"composer_preferences": {"disabled_mcp_server_ids": disabled}},
        extra={},
        created_at="2026-01-01T00:00:00Z",
        updated_at="2026-01-01T00:00:00Z",
    )


def _live_agent_with_tools() -> SimpleNamespace:
    """Fake live agent whose workspace applies the disabled set exactly like
    the real Workspace facade (filter rows/count by alias)."""
    rows = [
        {"alias": "builtin", "name": "ask_user_question", "description": None},
        {"alias": "gsrv", "name": "g_tool", "description": None},
        {"alias": "wsrv", "name": "w_tool", "description": None},
    ]

    def get_tools(disabled=frozenset()):
        return [
            r for r in rows if r["alias"] == "builtin" or r["alias"] not in disabled
        ]

    def tool_count(disabled=frozenset()):
        return sum(
            1 for r in rows if r["alias"] != "builtin" and r["alias"] not in disabled
        )

    workspace = SimpleNamespace(
        get_tools=get_tools, tool_count=tool_count, warnings=[]
    )
    return SimpleNamespace(workspace=workspace)


def test_summary_omits_disabled_servers_from_local_tools() -> None:
    agent = _live_agent_with_tools()

    enabled = _summary_from_chat(_chat([]), workspace_id="ws1", live_agent=agent)
    assert {t.name for t in enabled.local_tools} == {
        "ask_user_question",
        "g_tool",
        "w_tool",
    }
    assert enabled.tool_count == 2

    disabled = _summary_from_chat(
        _chat(["gsrv"]), workspace_id="ws1", live_agent=agent
    )
    names = {t.name for t in disabled.local_tools}
    assert "g_tool" not in names  # the disabled server's tool is gone
    assert "ask_user_question" in names  # builtin kept
    assert "w_tool" in names  # other server kept
    assert disabled.tool_count == 1


def test_summary_exposes_pending_plan_review() -> None:
    summary = _summary_from_chat(
        _chat([]),
        workspace_id="ws1",
        pending_plan_slug="implementation-plan",
    )

    assert summary.pending_plan_slug == "implementation-plan"
