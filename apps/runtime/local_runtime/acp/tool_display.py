"""An external agent's own tools, recorded as the Cairnly tools they are.

Cairnly's chat draws its native tools by name and arguments: a ``read_file``
shows the excerpt, an ``edit_file`` its diff, an ``execute`` the terminal.
An ACP agent reports the same work in its own words (Claude's "Edit
src/app.ts", with a ``diff`` block; Codex's shell command; a ``kind`` of read,
edit, execute, search or fetch). This maps such a call onto the Cairnly tool and
argument names the chat already knows, so it is drawn the same way; anything
it cannot place keeps the agent's own title and the generic view.

Claude Agent names its tools in ``_meta.claudeCode.toolName``; any agent
gives ``kind``, ``locations``, ``rawInput`` and ``content`` (diffs among them).
"""

from __future__ import annotations

import json
import re
from typing import Any

_PATH_KEYS = ("file_path", "path", "file", "filename", "notebook_path")
# A tool result an adapter wrapped in a Markdown fence (Claude's ```console).
_FENCE = re.compile(r"^\s*```[\w-]*\n(.*?)\n?```\s*$", re.DOTALL)

# Claude Agent's tool names, by the Cairnly tool each is.
_CLAUDE_TOOLS = {
    "Read": "read_file",
    "Write": "write_file",
    "Edit": "edit_file",
    "MultiEdit": "edit_file",
    "NotebookEdit": "edit_file",
    "Bash": "execute",
    "PowerShell": "execute",
    "Glob": "glob",
    "Grep": "grep",
    "LS": "ls",
    "WebFetch": "web_fetch",
    "WebSearch": "web_search",
    "TodoWrite": "write_todos",
    # Claude Code's (and Qoder's) task list, which replaced TodoWrite.
    "TaskCreate": "add_todo",
    "TaskUpdate": "update_todo_status",
    "TaskList": "read_todos",
    "TaskGet": "read_todos",
    "Skill": "load_skill",
}


def _first(raw: dict[str, Any], keys: tuple[str, ...]) -> Any:
    return next((raw[key] for key in keys if raw.get(key) not in (None, "")), None)


def _vendor_tool_name(meta: Any) -> str | None:
    if not isinstance(meta, dict):
        return None
    for vendor in meta.values():
        name = vendor.get("toolName") if isinstance(vendor, dict) else None
        if isinstance(name, str):
            return name
    return None


def cairnly_tool(state: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
    """The Cairnly tool name and arguments an agent's call amounts to, if it is one."""
    given = state.get("raw_input")
    raw: dict[str, Any] = given if isinstance(given, dict) else {}
    kind = state.get("kind")
    vendor = _vendor_tool_name(state.get("field_meta"))
    name = _CLAUDE_TOOLS.get(vendor or "")
    locations = state.get("locations") or []
    path = _first(raw, _PATH_KEYS) or (locations[0].get("path") if locations else None)
    diffs = [item for item in state.get("content") or [] if item.get("type") == "diff"]

    if name is None:
        name = {
            "read": "read_file",
            "edit": "edit_file",
            "execute": "execute",
            "search": "grep",
            "fetch": "web_fetch",
        }.get(kind or "")
    if name is None:
        return None

    if name == "read_file":
        if not path:
            return None
        args: dict[str, Any] = {"path": path}
        for key in ("offset", "limit"):
            if raw.get(key) is not None:
                args[key] = raw[key]
        return name, args
    if name in {"edit_file", "write_file"}:
        if diffs:
            diff = diffs[0]
            target = diff.get("path") or path
            if diff.get("old_text") is None:
                return "write_file", {"path": target, "content": diff.get("new_text") or ""}
            return "edit_file", {
                "path": target,
                "old_string": diff.get("old_text") or "",
                "new_string": diff.get("new_text") or "",
            }
        content = _first(raw, ("content", "file_text", "file_content"))
        if name == "write_file" and path and isinstance(content, str):
            return name, {"path": path, "content": content}
        old, new = raw.get("old_string"), raw.get("new_string")
        if path and isinstance(old, str) and isinstance(new, str):
            return "edit_file", {"path": path, "old_string": old, "new_string": new}
        return None
    if name == "execute":
        command = _first(raw, ("command", "cmd", "script"))
        if isinstance(command, list):
            command = " ".join(str(part) for part in command)
        command = command or state.get("title")
        if not command:
            return None
        args = {"command": command}
        if isinstance(raw.get("description"), str):
            args["description"] = raw["description"]
        return name, args
    if name in {"grep", "glob", "ls"}:
        pattern = _first(raw, ("pattern", "query", "regex", "glob"))
        if name == "ls":
            return (name, {"path": path}) if path else None
        if not pattern:
            return None
        args = {"pattern": pattern}
        if path:
            args["path"] = path
        return name, args
    if name in {"web_fetch", "web_search"}:
        url = _first(raw, ("url", "href"))
        query = _first(raw, ("query", "q"))
        if url:
            return "web_fetch", {"url": url}
        if query:
            return "web_search", {"query": query}
        return None
    if name == "write_todos":
        todos = raw.get("todos")
        return (name, {"todos": todos}) if isinstance(todos, list) else None
    if name == "add_todo":
        content = _first(raw, ("subject", "content", "title"))
        if not isinstance(content, str):
            return None
        return name, {"content": content, "active_form": raw.get("activeForm") or content}
    if name == "update_todo_status":
        todo_id = _first(raw, ("taskId", "id"))
        if todo_id is None:
            return None
        if raw.get("status") == "deleted":
            return "remove_todo", {"todo_id": str(todo_id)}
        args = {"todo_id": str(todo_id)}
        if isinstance(raw.get("status"), str):
            args["status"] = raw["status"]
        return name, args
    if name == "read_todos":
        return name, {}
    if name == "load_skill":
        skill = _first(raw, ("skill", "name", "command"))
        return (name, {"name": str(skill)}) if skill else None
    return None


# Claude Code's "Exit code 3" first line on a failed Bash call.
_EXIT_LINE = re.compile(r"^Exit code (-?\d+)\n?")
# Cairnly's own execute status line, already there (Codex results, a Cairnly tool).
_COMMAND_STATUS = re.compile(r"^Command (failed|succeeded|finished) \(")
# Claude Code's "     1→text" numbering, as Cairnly's read view numbers lines ("1\ttext").
_ARROW_NUMBER = re.compile(r"^(\s*\d+)\u2192", re.MULTILINE)
_FOUND_FILES = re.compile(r"^Found \d+ files?$")
_MATCH_LINE = re.compile(r"^.+?:\d+:")
_NOTHING_FOUND = {"No files found", "No matches found"}


def command_result(output: str, exit_code: int | None, *, failed: bool) -> str:
    """A command's output under the status line Cairnly's execute view reads its exit code from."""
    if exit_code is None and failed:
        status = "Command failed (no exit code):"
    elif exit_code is None:
        status = "Command finished (exit code unknown):"
    elif failed or exit_code != 0:
        status = f"Command failed (exit code {exit_code}):"
    else:
        status = f"Command succeeded (exit code {exit_code}):"
    return f"{status}\n{output}" if output else status


def _listed(header: str, lines: list[str]) -> str:
    return "\n".join([header, *(f"  {line}" for line in lines)])


def _search_result(name: str, pattern: str, output: str) -> str:
    """Claude Code's Grep and Glob results, in the wording Cairnly's search views count."""
    lines = [line for line in output.strip().splitlines() if line.strip()]
    if not lines or lines[0].strip() in _NOTHING_FOUND:
        return f"No files matching '{pattern}'" if name == "glob" else f"No matches for '{pattern}'"
    if name == "glob":
        return _listed(f"Found {len(lines)} file(s) matching '{pattern}':", lines)
    if _FOUND_FILES.match(lines[0]):
        return _listed(f"Files containing '{pattern}':", lines[1:])
    if all(_MATCH_LINE.match(line) for line in lines):
        return _listed(f"Matches for '{pattern}':", lines)
    # Counts, or a format this does not know: as the agent wrote it.
    return output


def cairnly_result(name: str, args: dict[str, Any], output: str, *, failed: bool = False) -> str:
    """The agent's result text in the form the Cairnly tool's view reads.

    Cairnly's views read a result's wording: an execute's exit code from its
    status line, a grep's or glob's count from its header, a failure of any
    other tool from a leading ``Error:``. A failed call reads as failed after
    a reload too, since the text is what the transcript keeps.
    """
    if match := _FENCE.match(output):
        output = match.group(1)
    if name == "web_fetch":
        # The page view reads {url, title, content}.
        return json.dumps(
            {"url": args.get("url", ""), "title": "", "content": output}, ensure_ascii=False
        )
    if name == "execute":
        if _COMMAND_STATUS.match(output):
            return output
        exit_line = _EXIT_LINE.match(output)
        # A failed call names its exit code; a finished one does not, so it reads as finished.
        code = int(exit_line.group(1)) if exit_line else None
        return command_result(
            output[exit_line.end() :] if exit_line else output, code, failed=failed
        )
    if failed:
        return output if output.lstrip().startswith("Error") else f"Error: {output}"
    if name in {"grep", "glob"} and isinstance(args.get("pattern"), str):
        return _search_result(name, args["pattern"], output)
    if name == "read_file":
        return _ARROW_NUMBER.sub(r"\1\t", output)
    return output
