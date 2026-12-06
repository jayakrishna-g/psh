"""An Agent SDK turn as Cairnly's stream events and ``content_parts``.

The SDK (Claude's, or Qoder's fork of it) reports a turn as messages: partial
stream events (text and thinking as they are written), assistant messages
(text, thinking, tool use) and user messages carrying tool results. Both
agents name their tools as Claude Code does, so each is drawn as the Cairnly tool
it is through the Claude mapping the ACP path uses
(:mod:`~local_runtime.acp.tool_display`): Read as ``read_file``, Edit as
``edit_file`` with its diff, Bash as ``execute``, and so on. Cairnly's own tools
(``mcp__cairnly__<tool>``) keep their names. Sub-agents (the Task or Agent tool)
are drawn as Cairnly's ``subagent`` card, and the sub-agent's own messages
(``parent_tool_use_id``) stream into it as ``sub_agent_event``s. A sub-agent
moved to the background keeps its card open: its Task call returns at once,
and its card closes when it reports (``task_notification``).
"""

from __future__ import annotations

import json
import re
from typing import Any

from local_runtime.acp.projection import TurnProjection
from local_runtime.acp.tool_display import cairnly_result, cairnly_tool

CAIRNLY_PREFIX = "mcp__cairnly__"
# The sub-agent tool, by its current and earlier name.
SUBAGENT_TOOLS = frozenset({"Task", "Agent"})
# Calls drawn elsewhere: ExitPlanMode's plan is Cairnly's plan card.
HIDDEN_TOOLS = frozenset({"ExitPlanMode"})
# The Cairnly todo tools a task-list call is drawn as; each change updates the todo panel.
TODO_TOOLS = frozenset({"write_todos", "add_todo", "update_todo_status", "remove_todo"})
# A background task's last statuses (``task_notification``, ``task_updated``).
TASK_ENDED = frozenset({"completed", "failed", "stopped", "killed"})
# "Task #3 created successfully: …": the id a later TaskUpdate names.
_CREATED_ID = re.compile(r"#(\w+)")


def _json(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def tool_view(name: str, args: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """The Cairnly tool a Claude tool call is drawn as, and its arguments."""
    if name.startswith(CAIRNLY_PREFIX):
        return name.removeprefix(CAIRNLY_PREFIX), args
    if name in SUBAGENT_TOOLS:
        return "subagent", {
            "description": str(args.get("description") or "sub-agent"),
            "prompt": str(args.get("prompt") or ""),
        }
    view = cairnly_tool({"raw_input": args, "field_meta": {"claudeCode": {"toolName": name}}})
    return view if view is not None else (name, args)


def result_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            str(block.get("text", "")) for block in content if isinstance(block, dict)
        ).strip()
    return "" if content is None else _json(content)


class AgentSdkTurnProjection(TurnProjection):
    def __init__(
        self, turn_id: str, *, source: str, todos: dict[str, dict[str, Any]] | None = None
    ) -> None:
        super().__init__(turn_id)
        # The agent's task list by id: the chat's, since it outlives a turn.
        self.todos = todos if todos is not None else {}
        # ``claude`` or ``qoder``: scopes the agent's ids, names its sub-agents.
        self.source = source
        self._cards: dict[str, dict[str, Any]] = {}
        # Sub-agents by their Task call's id.
        self.children: dict[str, dict[str, Any]] = {}
        # Sub-agents moved to the background, and their task ids (``task_started``).
        self.backgrounded: set[str] = set()
        self.task_ids: dict[str, str] = {}
        # A Task call's result that came while its sub-agent was being moved.
        self._held: dict[str, tuple[str, bool]] = {}
        # Message ids whose text and thinking already streamed.
        self._streamed: set[str] = set()
        # The last request's token usage: what the context holds once the turn ends.
        self._last_usage: dict[str, Any] | None = None
        self._streaming: str | None = None
        self._block: str | None = None
        # The last top-level assistant message's uuid: where an edit can fork back to.
        self.last_message_uuid: str | None = None
        # The turn's own user message, as the agent saved it (when it replays it).
        self.user_uuid: str | None = None

    # -- Text ----------------------------------------------------------------

    def _text(self, part_type: str, delta: str) -> list[dict[str, Any]]:
        if not delta:
            return []
        last = self.parts[-1] if self.parts else None
        if last is not None and last["type"] == part_type and self._block == part_type:
            last["text"] += delta
        else:
            if part_type == "text" and self.text and not self.text.endswith("\n"):
                delta = "\n\n" + delta
            self._append({"type": part_type, "text": delta})
        self._block = part_type
        return [{"type": "text_delta" if part_type == "text" else "reasoning_delta", "text": delta}]

    # -- Tool cards ----------------------------------------------------------

    def _open(self, tool_use_id: str, name: str, args: dict[str, Any]) -> list[dict[str, Any]]:
        if tool_use_id in self._cards or name in HIDDEN_TOOLS:
            return []
        cairnly_name, cairnly_args = tool_view(name, args)
        call_id = self.call_id(tool_use_id)
        arguments = _json(cairnly_args)
        part = {
            "type": "tool-call",
            "toolCallId": call_id,
            "toolName": cairnly_name,
            "args": arguments,
            "state": "running",
        }
        self._append(part)
        self._cards[tool_use_id] = {"part": part, "name": cairnly_name, "args": cairnly_args}
        self._block = None
        events: list[dict[str, Any]] = [
            {"type": "tool_call", "call_id": call_id, "name": cairnly_name, "arguments": arguments}
        ]
        if name in SUBAGENT_TOOLS:
            self.children[tool_use_id] = {"output": ""}
            events.append(
                self._child_event(
                    tool_use_id, {"kind": "task_started", "description": cairnly_args["description"]}
                )
            )
        return events

    def _close(self, tool_use_id: str, output: str, *, failed: bool) -> list[dict[str, Any]]:
        card = self._cards.get(tool_use_id)
        if card is None or "result" in card:
            return []
        call_id = self.call_id(tool_use_id)
        output = cairnly_result(card["name"], card["args"], output, failed=failed)
        card["part"]["state"] = "failed" if failed else "completed"
        result = {"type": "tool-result", "toolCallId": call_id, "result": output}
        self._append(result)
        card["result"] = result
        events: list[dict[str, Any]] = [
            {"type": "tool_result", "call_id": call_id, "name": card["name"], "output": output}
        ]
        if card["name"] in TODO_TOOLS and not failed:
            events.extend(self._todos_changed(card["name"], card["args"], output))
        if tool_use_id in self.children:
            kind = "task_error" if failed else "task_completed"
            field = "error" if failed else "output"
            events.append(self._child_event(tool_use_id, {"kind": kind, field: output}))
        return events

    def _todos_changed(self, name: str, args: dict[str, Any], output: str) -> list[dict[str, Any]]:
        """The todo panel's list after a task-list call (``todo_state``)."""
        if name == "write_todos":
            self.todos.clear()
            for index, todo in enumerate(args.get("todos") or []):
                if isinstance(todo, dict):
                    self.todos[str(index)] = todo
        elif name == "add_todo":
            created = _CREATED_ID.search(output)
            todo_id = created.group(1) if created else str(len(self.todos) + 1)
            self.todos[todo_id] = {
                "content": args["content"],
                "activeForm": args.get("active_form"),
                "status": "pending",
            }
        elif name == "remove_todo":
            self.todos.pop(str(args.get("todo_id")), None)
        elif (todo := self.todos.get(str(args.get("todo_id")))) is not None and args.get("status"):
            todo["status"] = args["status"]
        statuses = {"pending", "in_progress", "completed"}
        return [
            {
                "type": "todo_state",
                "todos": [
                    {
                        "id": f"{self.source}:{todo_id}",
                        "content": str(todo.get("content") or ""),
                        "status": todo.get("status")
                        if todo.get("status") in statuses
                        else "pending",
                        "active_form": str(todo.get("activeForm") or todo.get("content") or ""),
                        "depends_on": [],
                    }
                    for todo_id, todo in self.todos.items()
                ],
            }
        ]

    def card_for(self, tool: str, arguments: dict[str, Any]) -> str | None:
        """The open card of a Cairnly tool call with these arguments (the sub-agent's parent)."""
        for tool_use_id, card in reversed(list(self._cards.items())):
            if card["name"] == tool and card["args"] == arguments and "result" not in card:
                return self.call_id(tool_use_id)
        return None

    # -- Sub-agents ----------------------------------------------------------

    def _child_event(self, parent: str, payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "type": "sub_agent_event",
            "task_id": parent,
            "depth": 1,
            "parent_tool_call_id": self.call_id(parent),
            "subagent_type": self.source,
            **payload,
        }

    def _child(self, parent: str, message: Any) -> list[dict[str, Any]]:
        kind = type(message).__name__
        if kind == "StreamEvent":
            delta = (message.event or {}).get("delta") or {}
            if delta.get("type") == "text_delta":
                return [
                    self._child_event(parent, {"kind": "text_delta", "text": delta.get("text", "")})
                ]
            if delta.get("type") == "thinking_delta":
                return [
                    self._child_event(
                        parent, {"kind": "thinking_delta", "text": delta.get("thinking", "")}
                    )
                ]
            return []
        events: list[dict[str, Any]] = []
        for block in getattr(message, "content", None) or []:
            block_kind = type(block).__name__
            if block_kind == "ToolUseBlock":
                name, args = tool_view(block.name, block.input or {})
                events.append(
                    self._child_event(
                        parent,
                        {
                            "kind": "tool_call_start",
                            "tool_call_id": block.id,
                            "tool_name": name,
                            "args": _json(args),
                        },
                    )
                )
            elif block_kind == "ToolResultBlock":
                events.append(
                    self._child_event(
                        parent,
                        {
                            "kind": "tool_result",
                            "tool_call_id": block.tool_use_id,
                            "result": result_text(block.content),
                            "is_error": bool(block.is_error),
                        },
                    )
                )
            elif block_kind == "TextBlock" and kind == "AssistantMessage":
                self.children[parent]["output"] = block.text
        return events

    def running_subagents(self) -> list[str]:
        """The Task calls whose sub-agents run in the foreground."""
        return [
            tool_use_id
            for tool_use_id in self.children
            if "result" not in self._cards[tool_use_id] and tool_use_id not in self.backgrounded
        ]

    def background(self, tool_use_id: str) -> None:
        """The sub-agent is being moved: its Task call's result is not its answer."""
        self.backgrounded.add(tool_use_id)

    def foreground(self, tool_use_id: str) -> list[dict[str, Any]]:
        """The move failed: a result that came meanwhile is the sub-agent's answer."""
        self.backgrounded.discard(tool_use_id)
        held = self._held.pop(tool_use_id, None)
        return self._close(tool_use_id, held[0], failed=held[1]) if held else []

    @property
    def waiting_on_background(self) -> bool:
        """A sub-agent moved to the background has not reported yet."""
        return any("result" not in self._cards[tool_use_id] for tool_use_id in self.backgrounded)

    def background_tasks(self) -> list[str]:
        """The task ids of the sub-agents still running in the background."""
        return [
            self.task_ids[tool_use_id]
            for tool_use_id in self.backgrounded
            if tool_use_id in self.task_ids and "result" not in self._cards[tool_use_id]
        ]

    # -- Messages ------------------------------------------------------------

    def message(self, message: Any) -> list[dict[str, Any]]:
        """Events for one message of the turn."""
        parent = getattr(message, "parent_tool_use_id", None)
        if parent and parent in self.children:
            return self._child(parent, message)
        kind = type(message).__name__
        if kind == "StreamEvent":
            return self._stream(message)
        if kind == "AssistantMessage":
            return self._assistant(message)
        if kind == "UserMessage":
            return self._tool_results(message)
        if kind == "ResultMessage":
            return self._usage(message)
        return self._task(message)

    def _task(self, message: Any) -> list[dict[str, Any]]:
        """A task's start and end: a backgrounded sub-agent's card closes on its end."""
        data = getattr(message, "data", None) or {}
        subtype = getattr(message, "subtype", None)
        tool_use_id = data.get("tool_use_id")
        if subtype == "task_started" and tool_use_id and data.get("task_id"):
            self.task_ids[tool_use_id] = str(data["task_id"])
            return []
        if subtype == "task_notification":
            status = data.get("status")
        elif subtype == "task_updated":
            status = (data.get("patch") or {}).get("status")
            tool_use_id = next(
                (call for call, task in self.task_ids.items() if task == data.get("task_id")),
                None,
            )
        else:
            return []
        if tool_use_id not in self.backgrounded or status not in TASK_ENDED:
            return []
        output = self.children[tool_use_id]["output"] or str(data.get("summary") or "")
        return self._close(tool_use_id, output, failed=status != "completed")

    def _stream(self, message: Any) -> list[dict[str, Any]]:
        event = message.event or {}
        if event.get("type") == "message_start":
            self._streaming = (event.get("message") or {}).get("id")
            if self._streaming:
                self._streamed.add(self._streaming)
            return []
        if event.get("type") == "content_block_start":
            self._block = None
            return []
        delta = event.get("delta") or {}
        if delta.get("type") == "text_delta":
            return self._text("text", str(delta.get("text") or ""))
        if delta.get("type") == "thinking_delta":
            return self._text("reasoning", str(delta.get("thinking") or ""))
        return []

    def _assistant(self, message: Any) -> list[dict[str, Any]]:
        if getattr(message, "uuid", None):
            self.last_message_uuid = message.uuid
        usage = getattr(message, "usage", None)
        if isinstance(usage, dict) and usage:
            self._last_usage = usage
        streamed = getattr(message, "message_id", None) in self._streamed
        events: list[dict[str, Any]] = []
        for block in message.content or []:
            block_kind = type(block).__name__
            if block_kind == "TextBlock" and not streamed:
                events.extend(self._text("text", block.text))
            elif block_kind == "ThinkingBlock" and not streamed:
                events.extend(self._text("reasoning", block.thinking))
            elif block_kind == "ToolUseBlock":
                events.extend(self._open(block.id, block.name, block.input or {}))
        return events

    def _tool_results(self, message: Any) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        content = message.content if isinstance(message.content, list) else []
        if self.user_uuid is None and not any(
            type(block).__name__ == "ToolResultBlock" for block in content
        ):
            # The prompt itself, replayed: what a rewind to this turn names.
            self.user_uuid = getattr(message, "uuid", None)
            return events
        for block in content:
            if type(block).__name__ == "ToolResultBlock":
                output = result_text(block.content)
                if block.tool_use_id in self.backgrounded:
                    # "Running in the background": its card waits for its answer.
                    self._held[block.tool_use_id] = (output, bool(block.is_error))
                    continue
                if block.tool_use_id in self.children and not output:
                    output = self.children[block.tool_use_id]["output"]
                events.extend(self._close(block.tool_use_id, output, failed=bool(block.is_error)))
        return events

    def _usage(self, message: Any) -> list[dict[str, Any]]:
        # The result's usage adds up every request of the turn (each one resends
        # the conversation), so a turn of tool calls would read as several
        # contexts. The last request's prompt and reply are what the context holds.
        prompt = ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
        if self._last_usage is not None:
            usage, keys = self._last_usage, (*prompt, "output_tokens")
        else:
            usage, keys = message.usage or {}, prompt
        used = sum(int(usage.get(key) or 0) for key in keys)
        windows = [
            int(model.get("contextWindow") or 0)
            for model in (message.model_usage or {}).values()
            if isinstance(model, dict)
        ]
        return self.usage_event(used, max(windows, default=0))

    def usage_event(self, used: int, window: int) -> list[dict[str, Any]]:
        """The context in use, as the stream reports it (none when the agent reports none)."""
        if not used:
            return []
        self.context_usage = {"tokens": used, "context_window": window}
        event: dict[str, Any] = {
            "type": "context_usage",
            "context_tokens_estimate": used,
            "context_window": window or None,
            "source": "harness",
        }
        if window:
            event["context_fraction"] = used / window
        return [event]

    def finish(self, reason: str) -> list[dict[str, Any]]:
        explanation = (
            "Turn stopped before the tool returned a result"
            if reason in {"user_stopped", "interrupted"}
            else "The agent ended the turn without a tool result"
        )
        events: list[dict[str, Any]] = []
        for tool_use_id in list(self._cards):
            events.extend(self._close(tool_use_id, explanation, failed=True))
        return events
