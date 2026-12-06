"""Translate one ACP turn into the runtime's existing chat event/content shapes."""

from __future__ import annotations

import contextlib
import json
import re
from typing import Any

from acp.schema import (
    AgentMessageChunk,
    AgentPlanUpdate,
    AgentThoughtChunk,
    SessionNotification,
    TextContentBlock,
    ToolCallUpdate,
    UsageUpdate,
)

from local_runtime.acp.tool_bridge import TOOL_BRIDGE_SERVER_NAME, BridgeCall
from local_runtime.acp.tool_display import cairnly_result, cairnly_tool

_BRIDGE_PREFIX = f"mcp__{TOOL_BRIDGE_SERVER_NAME}__"
# How agents title a call to the cairnly MCP server: Qoder "show_html (cairnly MCP
# Server)" or "show_html (cairnly)", Codex "mcp.cairnly.show_html".
_BRIDGE_TITLES = (
    re.compile(rf"^([A-Za-z0-9_.-]+) \({TOOL_BRIDGE_SERVER_NAME}(?: MCP Server)?\)$"),
    re.compile(rf"^mcp(?:\.|__){TOOL_BRIDGE_SERVER_NAME}(?:\.|__)([A-Za-z0-9_-]+)$"),
)


def _json(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def _texts(blocks: Any) -> str | None:
    """The text of an MCP content-block list, if it is one."""
    if not isinstance(blocks, list) or not blocks or not all(isinstance(b, dict) for b in blocks):
        return None
    texts = [block["text"] for block in blocks if block.get("type") == "text" and "text" in block]
    return "\n".join(texts) if texts else None


def _bridged_result(output: Any) -> Any:
    """A Cairnly tool's own return value, out of the agent's report of the MCP result.

    Qoder reports one text block as ``{"result": text}`` and several (a preview's
    text and screenshot) as the block list; Codex reports the MCP result itself,
    ``{"result": {"content": [...]}, "error": null}``. As JSON text or as the
    value; the app shows the text either way.
    """
    with contextlib.suppress(ValueError, TypeError):
        value = json.loads(output) if isinstance(output, str) else output
        if isinstance(value, dict):
            if isinstance(value.get("error"), (str, dict)) and value.get("error"):
                error = value["error"]
                return error if isinstance(error, str) else _json(error)
            value = value.get("result", value)
            if isinstance(value, str):
                return value
            if isinstance(value, dict):
                value = value.get("content")
        if (text := _texts(value)) is not None:
            return text
    return output


def _collect_terminal_output(state: dict[str, Any], meta: Any) -> None:
    """Gather a command's output an agent streams in ``_meta`` (Codex, Claude)."""
    if not isinstance(meta, dict):
        return
    if isinstance(whole := meta.get("terminal_output"), dict) and isinstance(
        whole.get("data"), str
    ):
        state["terminal_text"] = whole["data"]
    if isinstance(delta := meta.get("terminal_output_delta"), dict) and isinstance(
        delta.get("data"), str
    ):
        state["terminal_text"] = state.get("terminal_text", "") + delta["data"]


def _only_status(output: Any) -> bool:
    """A result that says how a command ended but not what it printed."""
    return output is None or (
        isinstance(output, dict) and set(output) <= {"exit_code", "exitCode", "signal", "status"}
    )


def bridged_arguments(raw_input: Any) -> Any:
    """A Cairnly tool's own arguments, out of the agent's report of the MCP call.

    Codex wraps them as ``{"server": "cairnly", "tool": …, "arguments": {…}}``; Qoder
    sends them as they are.
    """
    if (
        isinstance(raw_input, dict)
        and raw_input.get("server") == TOOL_BRIDGE_SERVER_NAME
        and isinstance(raw_input.get("arguments"), dict)
    ):
        return raw_input["arguments"]
    return raw_input


def bridge_tool_name(fields: dict[str, Any]) -> str | None:
    """The Cairnly tool an agent's call reached through the ``cairnly`` MCP server, if any.

    A Cairnly tool keeps its own name in the transcript (``show_html``, not
    ``mcp__cairnly__show_html`` or ``mcp.cairnly.show_html``), so the app draws it as a
    native run's call.
    """
    meta = fields.get("field_meta") or fields.get("_meta") or {}
    for vendor in meta.values() if isinstance(meta, dict) else ():
        name = vendor.get("toolName") if isinstance(vendor, dict) else None
        if isinstance(name, str) and name.startswith(_BRIDGE_PREFIX):
            return name.removeprefix(_BRIDGE_PREFIX)
    raw_input = fields.get("raw_input")
    if (
        isinstance(raw_input, dict)
        and raw_input.get("server") == TOOL_BRIDGE_SERVER_NAME
        and isinstance(raw_input.get("tool"), str)
    ):
        return raw_input["tool"]
    title = fields.get("title") or ""
    for pattern in _BRIDGE_TITLES:
        if match := pattern.match(title):
            return match.group(1)
    return None


class TurnProjection:
    """One turn of an external agent, as Cairnly's stream events and ``content_parts``.

    The parts are what the transcript stores for reload; the events are what
    the live stream sends. Each agent family maps its own events onto these
    (:class:`AcpTurnProjection` for ACP, a native adapter's for its protocol).
    """

    # Scopes the agent's own ids in Cairnly's: ``<turn>:<source>:<native id>``.
    source = "acp"

    def __init__(self, turn_id: str) -> None:
        self.turn_id = turn_id
        self.parts: list[dict[str, Any]] = []
        self.context_usage: dict[str, int] | None = None
        # Cairnly tools served this turn, in order (what the transcript records).
        self.bridge_calls: list[BridgeCall] = []

    @property
    def text(self) -> str:
        return "".join(part["text"] for part in self.parts if part["type"] == "text")

    def bridge_started(self, call: BridgeCall) -> None:
        self.bridge_calls.append(call)

    def call_id(self, native_id: str) -> str:
        return f"{self.turn_id}:{self.source}:{native_id}"

    def drawn_as(self, call_id: str) -> tuple[str, dict[str, Any]] | None:
        """The Cairnly tool a call's card was drawn as, and its arguments, once it is drawn."""
        part = next(
            (
                part
                for part in self.parts
                if part["type"] == "tool-call" and part.get("toolCallId") == call_id
            ),
            None,
        )
        if part is None:
            return None
        try:
            args = json.loads(part["args"]) if isinstance(part["args"], str) else part["args"]
        except ValueError:
            return None
        return (str(part["toolName"]), args) if isinstance(args, dict) else None

    def _append(self, part: dict[str, Any]) -> None:
        part["order"] = len(self.parts)
        self.parts.append(part)

    def finish(self, reason: str) -> list[dict[str, Any]]:
        """Close what the turn left open when it stops or ends."""
        return []


class AcpTurnProjection(TurnProjection):
    def __init__(self, turn_id: str) -> None:
        super().__init__(turn_id)
        self.tools: dict[str, dict[str, Any]] = {}

    def _claim(self, name: str | None, raw_input: Any) -> BridgeCall | None:
        """The served call an agent's tool card reports, if it reports one.

        Linked by the Cairnly tool's name when the agent's naming is recognised,
        else by the arguments: a card whose input is, or wraps, a served call's
        arguments is that call, whatever the agent named it. The oldest
        unlinked match wins, as calls of one tool are reported in order.
        """
        linked = [state["call"] for state in self.tools.values() if "call" in state]
        open_calls = [
            call for call in self.bridge_calls if not any(call is seen for seen in linked)
        ]

        def carries(call: BridgeCall) -> bool:
            if not call.arguments or not isinstance(raw_input, dict):
                return False
            return raw_input == call.arguments or call.arguments in raw_input.values()

        if name is not None:
            named = [call for call in open_calls if call.tool == name]
            return next((call for call in named if carries(call)), named[0] if named else None)
        return next((call for call in open_calls if carries(call)), None)

    def served(self, tool: str, arguments: dict[str, Any]) -> BridgeCall | None:
        """The newest call of ``tool`` with ``arguments`` the cairnly MCP server is serving."""
        return next(
            (
                call
                for call in reversed(self.bridge_calls)
                if call.tool == tool and call.arguments == arguments and call.result is None
            ),
            None,
        )

    def card_for(self, call: BridgeCall) -> tuple[str | None, list[dict[str, Any]]]:
        """The agent's tool card for a served call, linked now, and its update.

        A sub-agent reports into its parent's card by id while it runs, before
        the agent's next update would link the card to the served call.
        """
        for native_id, state in self.tools.items():
            if state.get("call") is call:
                return self.call_id(native_id), []
        for native_id, state in self.tools.items():
            if "call" in state or "result" in state:
                continue
            raw_input = state.get("raw_input")
            carries = isinstance(raw_input, dict) and (
                raw_input == call.arguments or call.arguments in raw_input.values()
            )
            if state.get("bridged") == call.tool or carries:
                state["call"] = call
                # Re-sent under the Cairnly tool's name, so the app draws its card.
                return self.call_id(native_id), self.tool(ToolCallUpdate(tool_call_id=native_id))
        return None, []

    def tool(self, update: Any) -> list[dict[str, Any]]:
        native_id = update.tool_call_id
        state = self.tools.setdefault(native_id, {})
        fields = update.model_dump(mode="json", exclude_none=True)
        _collect_terminal_output(state, fields.get("field_meta"))
        state.update(fields)
        events = []
        call_id = self.call_id(native_id)
        if bridged := bridge_tool_name(fields):
            state["bridged"] = bridged
        raw_input = state.get("raw_input", {"title": state.get("title", "Agent tool")})
        call = state.get("call") or self._claim(state.get("bridged"), state.get("raw_input"))
        if call is not None:
            # What the cairnly MCP server served, not the agent's report of it.
            state["call"] = call
            state["bridged"] = call.tool
            arguments = _json(call.arguments)
        else:
            arguments = _json(bridged_arguments(raw_input) if state.get("bridged") else raw_input)
        view = None if state.get("bridged") else cairnly_tool(state)
        if view is not None:
            # The agent's own read, edit, shell or search, drawn as Cairnly's.
            arguments = _json(view[1])
        name = (
            state.get("bridged")
            or (view[0] if view else None)
            or state.get("title")
            or state.get("kind")
            or "Agent tool"
        )
        if "part" not in state:
            part = {
                "type": "tool-call",
                "toolCallId": call_id,
                "toolName": name,
                "args": arguments,
                "state": state.get("status", "running"),
            }
            self._append(part)
            state["part"] = part
            events.append(
                {"type": "tool_call", "call_id": call_id, "name": name, "arguments": arguments}
            )
        else:
            part = state["part"]
            if (part["toolName"], part["args"]) != (name, arguments):
                # Linked to a served call, or renamed: the live card updates by id.
                events.append(
                    {"type": "tool_call", "call_id": call_id, "name": name, "arguments": arguments}
                )
            part.update(toolName=name, args=arguments, state=state.get("status", "running"))
        if state.get("status") in {"completed", "failed"}:
            output = state.get("raw_output")
            if "terminal_text" in state and _only_status(output):
                # Codex reports a command's output as terminal text and its
                # result as just the exit code.
                output = state["terminal_text"]
            if call is not None and call.result is not None:
                output = call.result
            elif state.get("bridged") and output is not None:
                output = _bridged_result(output)
            if output is None:
                items = state.get("content", [])
                if view is not None:
                    # Diffs are drawn from the arguments; terminals have no text here.
                    items = [item for item in items if item.get("type") == "content"]
                output = "\n".join(
                    item.get("content", {}).get("text", "")
                    if item.get("type") == "content"
                    else _json(item)
                    for item in items
                )
            output = _json(output)
            if view is not None:
                output = cairnly_result(
                    view[0], view[1], output, failed=state.get("status") == "failed"
                )
            if "result" not in state:
                part = {"type": "tool-result", "toolCallId": call_id, "result": output}
                self._append(part)
                state["result"] = part
            else:
                state["result"]["result"] = output
            events.append(
                {"type": "tool_result", "call_id": call_id, "name": name, "output": output}
            )
        return events

    def update(self, notice: SessionNotification) -> list[dict[str, Any]]:
        update = notice.update
        kind = update.session_update
        if isinstance(update, (AgentMessageChunk, AgentThoughtChunk)):
            content = update.content
            if not isinstance(content, TextContentBlock):
                return []
            part_type = "text" if kind == "agent_message_chunk" else "reasoning"
            if self.parts and self.parts[-1]["type"] == part_type:
                self.parts[-1]["text"] += content.text
            else:
                self._append({"type": part_type, "text": content.text})
            return [
                {
                    "type": "text_delta" if part_type == "text" else "reasoning_delta",
                    "text": content.text,
                }
            ]
        if kind in {"tool_call", "tool_call_update"}:
            return self.tool(update)
        if isinstance(update, AgentPlanUpdate):
            return [
                {
                    "type": "todo_state",
                    "todos": [
                        {
                            "id": f"{self.turn_id}:plan:{index}",
                            "content": entry.content,
                            "status": entry.status,
                            "active_form": entry.content,
                            "depends_on": [],
                        }
                        for index, entry in enumerate(update.entries)
                    ],
                }
            ]
        if isinstance(update, UsageUpdate):
            self.context_usage = {"tokens": update.used, "context_window": update.size}
            return [
                {
                    "type": "context_usage",
                    "context_tokens_estimate": update.used,
                    "context_window": update.size,
                    "source": "harness",
                    **({"context_fraction": update.used / update.size} if update.size else {}),
                }
            ]
        return []

    def finish(self, reason: str) -> list[dict[str, Any]]:
        """Close unresolved tool cards when their owning turn stops or ends."""
        events = []
        for native_id, state in self.tools.items():
            if "result" in state:
                continue
            explanation = (
                "Turn stopped before the tool returned a result"
                if reason in {"user_stopped", "interrupted"}
                else "Agent ended the turn without a tool result"
            )
            events.extend(
                self.tool(
                    ToolCallUpdate(tool_call_id=native_id, status="failed", raw_output=explanation)
                )
            )
        return events
