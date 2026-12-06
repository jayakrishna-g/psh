"""A Codex turn as Cairnly's stream events and ``content_parts``.

Codex reports a turn as typed items (``item/started`` / ``item/completed``)
with deltas between them. This maps each onto the Cairnly tool the chat already
draws, so a Codex chat looks like a native one:

- ``commandExecution`` → ``execute`` (or ``read_file``, ``ls``, ``grep`` when
  Codex says the command only read, listed or searched), with its output;
- ``fileChange`` → ``edit_file`` / ``write_file`` per file, rebuilt from the
  unified diff so the chat shows the diff;
- ``dynamicToolCall`` → the Cairnly tool it served, by its own name;
- ``mcpToolCall``, ``webSearch`` and ``imageView`` as cards of their own;
- Codex's own sub-agents (``subAgentActivity``) as Cairnly's ``subagent`` card,
  with the child thread's work streamed into it as ``sub_agent_event``s, as
  Cairnly's own sub-agent's is (``collabAgentToolCall``'s waiting is left out);
- agent messages and reasoning as text and thoughts; the turn's plan as
  ``todo_state``; token usage as ``context_usage``.
"""

from __future__ import annotations

import json
import shlex
from typing import Any

from local_runtime.acp.projection import TurnProjection
from local_runtime.acp.tool_display import command_result, cairnly_result

_SHELLS = {"bash", "sh", "zsh"}


def _json(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def shell_command(command: str) -> str:
    """The command a ``/bin/zsh -lc '…'`` wrapper runs, or the command itself."""
    try:
        words = shlex.split(command)
    except ValueError:
        return command
    if len(words) == 3 and words[0].rsplit("/", 1)[-1] in _SHELLS and words[1] in {"-lc", "-c"}:
        return words[2]
    return command


def diff_sides(diff: str) -> tuple[str, str] | None:
    """The old and new text a unified diff's hunks show, or None when it has none."""
    old: list[str] = []
    new: list[str] = []
    in_hunk = False
    for line in diff.splitlines():
        if line.startswith("@@"):
            if in_hunk:
                old.append("…")
                new.append("…")
            in_hunk = True
            continue
        if not in_hunk or line.startswith(("---", "+++")):
            continue
        if line.startswith("-"):
            old.append(line[1:])
        elif line.startswith("+"):
            new.append(line[1:])
        elif line.startswith("\\"):
            continue
        else:
            text = line[1:] if line.startswith(" ") else line
            old.append(text)
            new.append(text)
    return ("\n".join(old), "\n".join(new)) if in_hunk else None


def _added_content(diff: str) -> str:
    sides = diff_sides(diff)
    return sides[1] if sides is not None else diff


def command_view(item: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """The Cairnly tool a command amounts to: a read, listing or search, else ``execute``."""
    command = shell_command(str(item.get("command") or ""))
    actions = item.get("commandActions") or []
    if len(actions) == 1 and isinstance(actions[0], dict):
        action = actions[0]
        kind, path = action.get("type"), action.get("path")
        if kind == "read" and path:
            return "read_file", {"path": path}
        if kind == "listFiles":
            return "ls", {"path": path or item.get("cwd") or "."}
        if kind == "search" and action.get("query"):
            args = {"pattern": action["query"]}
            if path:
                args["path"] = path
            return "grep", args
    args: dict[str, Any] = {"command": command}
    if item.get("cwd"):
        args["cwd"] = item["cwd"]
    if description := _describe_actions(actions):
        args["description"] = description
    return "execute", args


def _describe_actions(actions: list[Any]) -> str | None:
    """What a compound command does, from Codex's reading of it: "Read a.py, list src"."""
    parts = []
    for action in actions:
        if not isinstance(action, dict):
            continue
        kind, path = action.get("type"), action.get("path")
        target = action.get("name") or path
        if kind == "read" and target:
            parts.append(f"read {target}")
        elif kind == "listFiles":
            parts.append(f"list {path or '.'}")
        elif kind == "search" and action.get("query"):
            parts.append(f"search {action['query']!r}" + (f" in {path}" if path else ""))
    if not parts:
        return None
    text = ", ".join(parts)
    return text[0].upper() + text[1:]


def _command_text(item: dict[str, Any]) -> str:
    output = item.get("aggregatedOutput") or ""
    if item.get("status") == "declined":
        return output or "The command was not run: it was declined."
    return output


def _command_output(item: dict[str, Any]) -> str:
    """A command drawn as another tool (a read, a search): its output, and a failing exit code."""
    output = _command_text(item)
    code = item.get("exitCode")
    if item.get("status") == "declined":
        return output
    if isinstance(code, int) and code != 0:
        return f"{output.rstrip()}\n\n(exit code {code})".lstrip()
    return output


def _change_view(change: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    path = change.get("path") or ""
    kind = (change.get("kind") or {}).get("type")
    diff = change.get("diff") or ""
    if kind == "add":
        return "write_file", {"path": path, "content": _added_content(diff)}
    if kind == "delete":
        return "execute", {"command": f"rm {shlex.quote(path)}"}
    sides = diff_sides(diff)
    if sides is None:
        return "edit_file", {"path": path, "old_string": "", "new_string": diff}
    return "edit_file", {"path": path, "old_string": sides[0], "new_string": sides[1]}


def _mcp_output(item: dict[str, Any]) -> str:
    error = item.get("error")
    if isinstance(error, dict) and error.get("message"):
        return str(error["message"])
    result = item.get("result") or {}
    texts = [
        block.get("text", "")
        for block in result.get("content") or []
        if isinstance(block, dict) and block.get("type") == "text"
    ]
    if texts:
        return "\n".join(texts)
    if result.get("structuredContent") is not None:
        return _json(result["structuredContent"])
    return ""


def _dynamic_output(item: dict[str, Any]) -> str:
    return "\n".join(
        block.get("text", "")
        for block in item.get("contentItems") or []
        if isinstance(block, dict) and block.get("type") == "inputText"
    )


def _search_query(item: dict[str, Any]) -> str:
    action = item.get("action") or {}
    return str(item.get("query") or action.get("query") or " ".join(action.get("queries") or []))


class CodexTurnProjection(TurnProjection):
    source = "codex"

    def __init__(self, turn_id: str) -> None:
        super().__init__(turn_id)
        # Open tool cards by Cairnly card key (an item id, or ``<item>:<n>`` per file).
        self._cards: dict[str, dict[str, Any]] = {}
        # Messages and reasoning that streamed deltas (their completion adds nothing).
        self._streamed: set[str] = set()
        # Codex's sub-agents by child thread: their card and what they said last.
        self.children: dict[str, dict[str, Any]] = {}
        self._text_item: str | None = None

    # -- Text ----------------------------------------------------------------

    def _text(self, item_id: str, part_type: str, delta: str) -> list[dict[str, Any]]:
        if not delta:
            return []
        self._streamed.add(item_id)
        last = self.parts[-1] if self.parts else None
        if last is not None and last["type"] == part_type and self._text_item == item_id:
            last["text"] += delta
        else:
            if part_type == "text" and self.text and not self.text.endswith("\n"):
                # A new message after a tool call reads as a new paragraph.
                delta = "\n\n" + delta
            self._append({"type": part_type, "text": delta})
        self._text_item = item_id
        return [{"type": "text_delta" if part_type == "text" else "reasoning_delta", "text": delta}]

    # -- Tool cards ----------------------------------------------------------

    def _open(self, key: str, name: str, args: dict[str, Any]) -> list[dict[str, Any]]:
        if key in self._cards:
            return []
        call_id = self.call_id(key)
        arguments = _json(args)
        part = {
            "type": "tool-call",
            "toolCallId": call_id,
            "toolName": name,
            "args": arguments,
            "state": "running",
        }
        self._append(part)
        self._cards[key] = {"part": part, "name": name}
        self._text_item = None
        return [{"type": "tool_call", "call_id": call_id, "name": name, "arguments": arguments}]

    def _close(self, key: str, output: str, *, failed: bool = False) -> list[dict[str, Any]]:
        card = self._cards.get(key)
        if card is None or "result" in card:
            return []
        call_id = self.call_id(key)
        card["part"]["state"] = "failed" if failed else "completed"
        # In the wording Cairnly's views read a failure from.
        output = cairnly_result(card["name"], {}, output, failed=failed)
        result = {"type": "tool-result", "toolCallId": call_id, "result": output}
        self._append(result)
        card["result"] = result
        return [{"type": "tool_result", "call_id": call_id, "name": card["name"], "output": output}]

    def _cards_for(self, item: dict[str, Any]) -> list[tuple[str, str, dict[str, Any]]]:
        """Each card an item draws: (key, Cairnly tool name, arguments)."""
        kind, item_id = item.get("type"), str(item.get("id"))
        if kind == "commandExecution":
            return [(item_id, *command_view(item))]
        if kind == "fileChange":
            changes = [change for change in item.get("changes") or [] if isinstance(change, dict)]
            if len(changes) == 1:
                return [(item_id, *_change_view(changes[0]))]
            return [(f"{item_id}:{index}", *_change_view(c)) for index, c in enumerate(changes)]
        if kind == "dynamicToolCall":
            arguments = item.get("arguments")
            return [
                (item_id, str(item.get("tool")), arguments if isinstance(arguments, dict) else {})
            ]
        if kind == "mcpToolCall":
            arguments = item.get("arguments")
            name = f"{item.get('server')}.{item.get('tool')}"
            return [(item_id, name, arguments if isinstance(arguments, dict) else {})]
        if kind == "webSearch":
            return [(item_id, "web_search", {"query": _search_query(item)})]
        if kind == "imageView":
            return [(item_id, "read_file", {"path": item.get("path") or ""})]
        return []

    def _results_for(self, item: dict[str, Any]) -> list[tuple[str, str, bool]]:
        kind, item_id = item.get("type"), str(item.get("id"))
        status = item.get("status")
        failed = status in {"failed", "declined"}
        if kind == "commandExecution":
            if command_view(item)[0] == "execute":
                code = item.get("exitCode")
                return [
                    (
                        item_id,
                        command_result(
                            _command_text(item),
                            code if isinstance(code, int) else None,
                            failed=failed,
                        ),
                        failed,
                    )
                ]
            return [(item_id, _command_output(item), failed)]
        if kind == "fileChange":
            changes = [change for change in item.get("changes") or [] if isinstance(change, dict)]
            done = "Declined" if status == "declined" else "Applied" if not failed else "Failed"
            keys = (
                [item_id] if len(changes) == 1 else [f"{item_id}:{i}" for i in range(len(changes))]
            )
            return [
                (key, f"{done}: {change.get('path')}", failed)
                for key, change in zip(keys, changes, strict=True)
            ]
        if kind == "dynamicToolCall":
            return [(item_id, _dynamic_output(item), item.get("success") is False)]
        if kind == "mcpToolCall":
            return [(item_id, _mcp_output(item), bool(item.get("error")))]
        if kind == "webSearch":
            return [(item_id, _json(item.get("results") or ""), False)]
        if kind == "imageView":
            return [(item_id, "Viewed the image.", False)]
        return []

    # -- Notifications -------------------------------------------------------

    def notify(self, method: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        """Events for one of Codex's notifications about this turn."""
        if method == "item/agentMessage/delta":
            return self._text(str(params.get("itemId")), "text", str(params.get("delta") or ""))
        if method in {"item/reasoning/summaryTextDelta", "item/reasoning/textDelta"}:
            return self._text(
                str(params.get("itemId")), "reasoning", str(params.get("delta") or "")
            )
        if method == "item/started":
            item = params.get("item") or {}
            return [
                event
                for key, name, args in self._cards_for(item)
                for event in self._open(key, name, args)
            ]
        if method == "item/completed":
            return self._completed(params.get("item") or {})
        if method == "turn/plan/updated":
            return [self._plan(params.get("plan") or [])]
        if method == "thread/tokenUsage/updated":
            return self._usage(params.get("tokenUsage") or {})
        return []

    def _completed(self, item: dict[str, Any]) -> list[dict[str, Any]]:
        kind, item_id = item.get("type"), str(item.get("id"))
        if kind == "subAgentActivity":
            return self._sub_agent(item)
        if kind == "agentMessage":
            if item_id in self._streamed:
                return []
            return self._text(item_id, "text", str(item.get("text") or ""))
        if kind == "reasoning":
            if item_id in self._streamed:
                return []
            summary = "\n".join(str(part) for part in item.get("summary") or [] if part)
            return self._text(item_id, "reasoning", summary)
        events: list[dict[str, Any]] = []
        for key, name, args in self._cards_for(item):
            events.extend(self._open(key, name, args))
        for key, output, failed in self._results_for(item):
            events.extend(self._close(key, output, failed=failed))
        return events

    # -- Codex's own sub-agents ---------------------------------------------

    def _sub_agent(self, item: dict[str, Any]) -> list[dict[str, Any]]:
        thread = str(item.get("agentThreadId") or "")
        if not thread:
            return []
        if item.get("kind") == "started":
            if thread in self.children:
                return []
            # ``/root/first_heading`` → "first heading".
            label = str(item.get("agentPath") or "agent").rstrip("/").rsplit("/", 1)[-1]
            label = label.replace("_", " ").replace("-", " ") or "agent"
            key = f"agent-{thread}"
            events = self._open(key, "subagent", {"description": label, "prompt": ""})
            self.children[thread] = {"key": key, "label": label, "output": ""}
            started = self._child_event(thread, {"kind": "task_started", "description": label})
            return [*events, started]
        if item.get("kind") in {"completed", "failed", "closed"}:
            child = self.children.get(thread)
            if child is None:
                return []
            failed = item.get("kind") == "failed"
            output = child["output"] or ("The sub-agent failed" if failed else "Done")
            return self._close(child["key"], output, failed=failed)
        return []

    def _child_event(self, thread: str, payload: dict[str, Any]) -> dict[str, Any]:
        child = self.children[thread]
        return {
            "type": "sub_agent_event",
            "task_id": thread,
            "depth": 1,
            "parent_tool_call_id": self.call_id(child["key"]),
            "subagent_type": "codex",
            **payload,
        }

    def child_notify(
        self, thread: str, method: str, params: dict[str, Any]
    ) -> list[dict[str, Any]]:
        """Events for a notification from one of Codex's sub-agents' threads."""
        child = self.children.get(thread)
        if child is None:
            return []
        delta = str(params.get("delta") or "")
        if method == "item/agentMessage/delta":
            return [self._child_event(thread, {"kind": "text_delta", "text": delta})]
        if method in {"item/reasoning/summaryTextDelta", "item/reasoning/textDelta"}:
            return [self._child_event(thread, {"kind": "thinking_delta", "text": delta})]
        item = params.get("item") or {}
        if method == "item/started":
            return [
                self._child_event(
                    thread,
                    {
                        "kind": "tool_call_start",
                        "tool_call_id": key,
                        "tool_name": name,
                        "args": _json(args),
                    },
                )
                for key, name, args in self._cards_for(item)
            ]
        if method == "item/completed":
            if item.get("type") == "agentMessage":
                child["output"] = str(item.get("text") or child["output"])
                return []
            return [
                self._child_event(
                    thread,
                    {
                        "kind": "tool_result",
                        "tool_call_id": key,
                        "result": output,
                        "is_error": failed,
                    },
                )
                for key, output, failed in self._results_for(item)
            ]
        if method == "turn/completed":
            turn = params.get("turn") or {}
            if turn.get("status") == "failed":
                error = (turn.get("error") or {}).get("message") or "The sub-agent failed"
                return [self._child_event(thread, {"kind": "task_error", "error": str(error)})]
            return [
                self._child_event(thread, {"kind": "task_completed", "output": child["output"]})
            ]
        return []

    def _plan(self, steps: list[dict[str, Any]]) -> dict[str, Any]:
        status = {"pending": "pending", "inProgress": "in_progress", "completed": "completed"}
        return {
            "type": "todo_state",
            "todos": [
                {
                    "id": f"{self.turn_id}:plan:{index}",
                    "content": str(step.get("step") or ""),
                    "status": status.get(str(step.get("status")), "pending"),
                    "active_form": str(step.get("step") or ""),
                    "depends_on": [],
                }
                for index, step in enumerate(steps)
                if isinstance(step, dict)
            ],
        }

    def _usage(self, usage: dict[str, Any]) -> list[dict[str, Any]]:
        last = usage.get("last") or {}
        used = last.get("totalTokens")
        window = usage.get("modelContextWindow")
        if not isinstance(used, int):
            return []
        self.context_usage = {"tokens": used, "context_window": window or 0}
        event: dict[str, Any] = {
            "type": "context_usage",
            "context_tokens_estimate": used,
            "context_window": window,
            "source": "harness",
        }
        if isinstance(window, int) and window:
            event["context_fraction"] = used / window
        return [event]

    def finish(self, reason: str) -> list[dict[str, Any]]:
        explanation = (
            "Turn stopped before the tool returned a result"
            if reason in {"user_stopped", "interrupted"}
            else "Codex ended the turn without a tool result"
        )
        events: list[dict[str, Any]] = []
        for key in list(self._cards):
            events.extend(self._close(key, explanation, failed=True))
        return events
