"""Cairnly's own tools keep their names and results when an ACP agent calls them."""

from __future__ import annotations

import json

from acp.schema import SessionNotification
from local_runtime.acp.projection import AcpTurnProjection
from local_runtime.acp.tool_bridge import BridgeCall
from local_runtime.acp.tool_display import cairnly_result, cairnly_tool


def notice(update: dict) -> SessionNotification:
    return SessionNotification.model_validate({"sessionId": "s1", "update": update})


def test_a_bridged_call_is_recorded_under_the_cairnly_tool_name_with_its_own_result():
    # What Qoder 1.1.80 sent for a call to the cairnly MCP server's show_html.
    projection = AcpTurnProjection("turn1")
    projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "call_1",
                "title": "show_html (cairnly MCP Server)",
                "kind": "other",
                "status": "pending",
                "rawInput": {"title": "Hi", "html": "<p>hello</p>"},
                "_meta": {"qoder": {"toolName": "mcp__cairnly__show_html"}},
            }
        )
    )
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_1",
                "status": "completed",
                "rawOutput": '{"result":"Shown to the user."}',
            }
        )
    )
    assert events == [
        {
            "type": "tool_result",
            "call_id": "turn1:acp:call_1",
            "name": "show_html",
            "output": "Shown to the user.",
        }
    ]
    call = projection.parts[0]
    assert (call["toolName"], json.loads(call["args"])) == (
        "show_html",
        {"title": "Hi", "html": "<p>hello</p>"},
    )


def test_a_result_of_several_blocks_reads_as_its_text():
    # Qoder sent view_artifact's text and screenshot as the block list itself.
    blocks = [
        {"type": "text", "text": "Rendered the page."},
        {"type": "image", "source": {"type": "url", "url": "https://example.test/shot.jpg"}},
    ]
    projection = AcpTurnProjection("turn1")
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "call_3",
                "title": "view_artifact (cairnly)",
                "status": "completed",
                "rawOutput": blocks,
            }
        )
    )
    assert events[-1]["output"] == "Rendered the page."
    projection = AcpTurnProjection("turn1")
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "call_2",
                "title": "preview_html (cairnly)",
                "status": "completed",
                "rawOutput": json.dumps(
                    [
                        {"type": "text", "text": "Previewed the page: 42px tall."},
                        {"type": "image", "data": "aGk=", "mimeType": "image/png"},
                    ]
                ),
            }
        )
    )
    assert events[-1]["output"] == "Previewed the page: 42px tall."
    assert events[0]["name"] == "preview_html"


def test_an_agents_own_tool_keeps_the_agents_title():
    projection = AcpTurnProjection("turn1")
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "t",
                "title": "Read README.md",
                "kind": "read",
            }
        )
    )
    assert events[0]["name"] == "Read README.md"


def test_codexs_report_of_a_bridged_call_is_unwrapped_to_the_cairnly_tool():
    # What codex-acp sent for a call to the cairnly MCP server's show_html.
    projection = AcpTurnProjection("turn1")
    projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "call_c",
                "title": "mcp.cairnly.show_html",
                "kind": "other",
                "status": "in_progress",
                "rawInput": {
                    "server": "cairnly",
                    "tool": "show_html",
                    "arguments": {"title": "Wave", "html": "<p>wave</p>", "height": 304},
                },
            }
        )
    )
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_c",
                "status": "completed",
                "rawOutput": {
                    "result": {
                        "content": [{"type": "text", "text": "Shown to the user."}],
                        "structuredContent": None,
                    },
                    "error": None,
                },
            }
        )
    )
    call = projection.parts[0]
    assert call["toolName"] == "show_html"
    assert json.loads(call["args"]) == {"title": "Wave", "html": "<p>wave</p>", "height": 304}
    assert events[-1]["output"] == "Shown to the user."


def test_a_served_call_is_recorded_as_served_even_when_the_agent_summarises_it():
    # An agent that replaces MCP results with its own summary (T3 Code notes
    # Antigravity does): the transcript keeps what the cairnly server returned.
    projection = AcpTurnProjection("turn1")
    served = BridgeCall(tool="show_html", arguments={"title": "Wave", "html": "<p>w</p>"})
    projection.bridge_started(served)
    served.result = "Shown to the user."
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "c1",
                "title": "mcp__cairnly__show_html",
                "status": "completed",
                "rawInput": {"html": "(elided)"},
                "rawOutput": "I rendered a wave chart.",
            }
        )
    )
    assert events[0]["name"] == "show_html"
    assert json.loads(events[0]["arguments"]) == {"title": "Wave", "html": "<p>w</p>"}
    assert events[-1]["output"] == "Shown to the user."


def test_an_unrecognised_name_is_linked_by_the_arguments_it_carries():
    projection = AcpTurnProjection("turn1")
    first = BridgeCall(tool="load_skill", arguments={"skill_name": "a"}, result="A")
    second = BridgeCall(tool="load_skill", arguments={"skill_name": "b"}, result="B")
    projection.bridge_started(first)
    projection.bridge_started(second)
    # A naming no matcher knows, and its own wrapper around the arguments.
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "c2",
                "title": "Cairnly › skill",
                "status": "completed",
                "rawInput": {"payload": {"skill_name": "b"}},
            }
        )
    )
    assert (events[0]["name"], events[-1]["output"]) == ("load_skill", "B")
    # An agent's own tool with unrelated input is left as the agent reported it.
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "c3",
                "title": "Read",
                "rawInput": {"path": "x"},
            }
        )
    )
    assert events[0]["name"] == "Read"


def claude_call(projection, tool_id, tool_name, kind, raw_input, content, title="t", **extra):
    """Report one completed Claude Agent tool call, as claude-agent-acp shapes it."""
    return projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": tool_id,
                "title": title,
                "kind": kind,
                "status": "completed",
                "rawInput": raw_input,
                "content": content,
                "_meta": {"claudeCode": {"toolName": tool_name}},
                **extra,
            }
        )
    )


def text_block(text):
    return {"type": "content", "content": {"type": "text", "text": text}}


def test_claudes_tools_are_recorded_as_cairnlys_own():
    projection = AcpTurnProjection("turn1")
    read = claude_call(
        projection,
        "r",
        "Read",
        "read",
        {"file_path": "/p/app.ts", "offset": 1, "limit": 2},
        [text_block("```\n1\timport a\n2\timport b\n```")],
        title="Read /p/app.ts (1 - 2)",
    )
    assert (read[0]["name"], json.loads(read[0]["arguments"])) == (
        "read_file",
        {"path": "/p/app.ts", "offset": 1, "limit": 2},
    )
    # The excerpt reads as `cat -n` lines, as Cairnly's own read returns.
    assert read[-1]["output"] == "1\timport a\n2\timport b"

    edit = claude_call(
        projection,
        "e",
        "Edit",
        "edit",
        {"file_path": "/p/app.ts", "old_string": "a", "new_string": "b"},
        [{"type": "diff", "path": "/p/app.ts", "oldText": "const a", "newText": "const b"}],
    )
    # The diff view draws from old/new strings, so the agent's diff becomes them.
    assert (edit[0]["name"], json.loads(edit[0]["arguments"])) == (
        "edit_file",
        {"path": "/p/app.ts", "old_string": "const a", "new_string": "const b"},
    )

    write = claude_call(
        projection,
        "w",
        "Write",
        "edit",
        {"file_path": "/p/new.ts", "content": "x"},
        [{"type": "diff", "path": "/p/new.ts", "oldText": None, "newText": "export {}"}],
    )
    assert (write[0]["name"], json.loads(write[0]["arguments"])) == (
        "write_file",
        {"path": "/p/new.ts", "content": "export {}"},
    )

    bash = claude_call(
        projection,
        "b",
        "Bash",
        "execute",
        {"command": "npm test", "description": "Run tests"},
        [text_block("```console\n2 passed\n```")],
        title="npm test",
    )
    assert (bash[0]["name"], json.loads(bash[0]["arguments"])) == (
        "execute",
        {"command": "npm test", "description": "Run tests"},
    )
    # Under the status line Cairnly's execute view reads (and hides): no exit code was given.
    assert bash[-1]["output"] == "Command finished (exit code unknown):\n2 passed"


def test_any_agents_kinds_map_without_a_tool_name():
    # Codex and others give only `kind`, `locations` and their own raw input.
    projection = AcpTurnProjection("turn1")
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "x",
                "title": "Run ls -la",
                "kind": "execute",
                "status": "completed",
                "rawInput": {"command": ["ls", "-la"]},
                "content": [text_block("total 0")],
            }
        )
    )
    assert (events[0]["name"], json.loads(events[0]["arguments"])) == (
        "execute",
        {"command": "ls -la"},
    )
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "y",
                "title": "Search",
                "kind": "search",
                "status": "completed",
                "rawInput": {"query": "TODO", "path": "src"},
            }
        )
    )
    assert (events[0]["name"], json.loads(events[0]["arguments"])) == (
        "grep",
        {"pattern": "TODO", "path": "src"},
    )


def test_a_commands_streamed_terminal_output_is_its_result():
    # What codex-acp sent: output as terminal deltas, the result as an exit code.
    projection = AcpTurnProjection("turn1")
    projection.update(
        notice(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "t",
                "title": "Read file '/p/CONTEXT.md'",
                "kind": "read",
                "status": "in_progress",
                "locations": [{"path": "/p/CONTEXT.md"}],
            }
        )
    )
    projection.update(
        notice(
            {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "t",
                "status": "in_progress",
                "_meta": {"terminal_output_delta": {"data": "# Cairnly\n", "terminal_id": "t"}},
            }
        )
    )
    events = projection.update(
        notice(
            {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "t",
                "status": "completed",
                "rawOutput": {"exit_code": 0},
                "_meta": {"terminal_output_delta": {"data": "Glossary\n", "terminal_id": "t"}},
            }
        )
    )
    assert events[-1]["output"] == "# Cairnly\nGlossary\n"


def test_claude_codes_results_read_in_cairnlys_wording():
    assert cairnly_result("execute", {}, "Exit code 3\na.py", failed=True) == (
        "Command failed (exit code 3):\na.py"
    )
    assert cairnly_result("grep", {"pattern": "x"}, "Found 2 files\na.py\nb.py") == (
        "Files containing 'x':\n  a.py\n  b.py"
    )
    assert (
        cairnly_result("grep", {"pattern": "x"}, "a.py:2:x = 1") == "Matches for 'x':\n  a.py:2:x = 1"
    )
    assert cairnly_result("grep", {"pattern": "x"}, "No matches found") == "No matches for 'x'"
    assert cairnly_result("glob", {"pattern": "*.py"}, "a.py") == (
        "Found 1 file(s) matching '*.py':\n  a.py"
    )
    assert cairnly_result("read_file", {}, "     1→a\n     2→b") == "     1\ta\n     2\tb"
    assert cairnly_result("read_file", {}, "File does not exist.", failed=True) == (
        "Error: File does not exist."
    )


def test_claude_codes_task_list_and_skills_are_cairnlys_tools():
    def view(name, args):
        return cairnly_tool({"raw_input": args, "field_meta": {"claudeCode": {"toolName": name}}})

    assert view("TaskCreate", {"subject": "Ship", "activeForm": "Shipping"}) == (
        "add_todo",
        {"content": "Ship", "active_form": "Shipping"},
    )
    assert view("TaskUpdate", {"taskId": 2, "status": "completed"}) == (
        "update_todo_status",
        {"todo_id": "2", "status": "completed"},
    )
    assert view("TaskUpdate", {"taskId": "2", "status": "deleted"}) == (
        "remove_todo",
        {"todo_id": "2"},
    )
    assert view("TaskList", {}) == ("read_todos", {})
    assert view("Skill", {"skill": "pdf"}) == ("load_skill", {"name": "pdf"})
