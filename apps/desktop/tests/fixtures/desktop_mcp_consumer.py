"""Use the production per-chat desktop MCP connection against a native Desktop sidecar."""

import asyncio

from local_runtime.mcp.desktop import DesktopMcpHost


async def main():
    host = DesktopMcpHost()
    chat = host.for_chat("chat-smoke")
    try:
        acquired = await chat.acquire(workspace_id="workspace-smoke")
        assert acquired is not None, "Could not acquire the Desktop MCP connection"
        # The MCP session behind the toolset the chat's agent holds.
        toolset = acquired.toolset.session
        tool_names = {tool.name for tool in await toolset.list_tools()}
        assert {
            "desktop_ping", "desktop_echo", "desktop_sleep", "browser_list_tabs",
            "browser_open_tab", "browser_select_tab", "browser_close_tab",
            "browser_navigate", "browser_screenshot", "browser_snapshot",
            "browser_click", "browser_type", "browser_press_key", "browser_wait_for",
        }.issubset(tool_names)
        assert (await toolset.direct_call_tool("desktop_ping", {}))["message"] == "pong"
        echo = await toolset.direct_call_tool("desktop_echo", {"message": "native roundtrip"})
        assert echo["message"] == "native roundtrip"
        assert (await toolset.direct_call_tool("browser_list_tabs", {}))["tabs"] == []
        assert await host.cancel_operations(workspace_id="workspace-smoke", chat_id="chat-smoke")
        print("runtime desktop MCP consumed desktop_ping, echo, chat routing, and cancellation")
    finally:
        await chat.close()
        await host.close()


asyncio.run(main())
