from __future__ import annotations

from types import SimpleNamespace

from local_runtime.chat.agent import ChatAgent
from cairnly_sdk.chat.persistence import build_message_content_parts


def test_tool_result_with_blank_mcp_app_server_id_is_enriched() -> None:
    agent = object.__new__(ChatAgent)
    agent.workspace = SimpleNamespace(
        get_tool_ui_info=lambda tool_name: SimpleNamespace(
            resource_uri="ui://excalidraw/mcp-app.html",
            server_alias="excalidraw-app-demo",
        )
        if tool_name == "create_excalidraw"
        else None,
    )

    wire_event = agent._enrich_tool_result_with_mcp_app(
        {
            "type": "tool_result",
            "call_id": "tc-app",
            "name": "create_excalidraw",
            "output": "created",
            "mcp_app": {
                "resourceUri": "ui://excalidraw/mcp-app.html",
                "serverId": "",
            },
        }
    )

    assert wire_event["mcp_app"] == {
        "resourceUri": "ui://excalidraw/mcp-app.html",
        "serverId": "excalidraw-app-demo",
    }


def test_late_enriched_mcp_app_is_kept_for_committed_message() -> None:
    persisted = SimpleNamespace(
        tool_calls=[
            {
                "id": "tc-app",
                "name": "create_app",
                "args": "{}",
                "state": "completed",
                "result": "created",
                "order": 1,
                "result_order": 2,
            }
        ]
    )
    translator = SimpleNamespace(persisted=persisted)
    mcp_app = {"resourceUri": "ui://create-app/view", "serverId": "create-app"}

    ChatAgent._persist_enriched_tool_result_mcp_app(
        translator,
        {"type": "tool_result", "call_id": "tc-app", "mcp_app": mcp_app},
    )

    parts = build_message_content_parts(tool_calls=persisted.tool_calls)
    tool_result = next(part for part in parts if part.get("type") == "tool-result")
    assert tool_result["mcp_app"] == mcp_app
