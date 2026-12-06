"""A stand-in for the ``claude`` CLI, as the Agent SDK drives it (stream-json both ways).

It answers the SDK's control requests (initialize, set_model,
set_permission_mode, interrupt), sends its own (can_use_tool, and mcp_message
for the SDK's in-process ``cairnly`` server), and reports turns as Claude Code
does: system init, partial stream events, assistant and user messages, a
result. Sessions persist in ``CLAUDE_FAKE_HOME`` so a later process resumes
or forks one. It also plays ``qodercli`` under Qoder's SDK (a fork of the same
protocol): with ``--replay-user-messages`` it replays each prompt with the
uuid a ``rewind`` request names, and it answers ``get_context_usage`` and
``get_usage_info``. A turn's prompt picks what it does:

- ``hello``: a streamed reply;
- ``settings``: replies with how it was launched and what it was told;
- ``tool <name> <json>``: calls a Cairnly tool through the in-process server;
- ``bash <command>``: asks to run a command, replies with the decision;
- ``ask``: asks AskUserQuestion, replies with the answer;
- ``task``: runs a Task sub-agent that reads a file;
- ``slow-task``: runs a sub-agent until a ``background_tasks`` request (or a
  stop) for it, takes a steered message, ends, and wakes once the sub-agent
  reports;
- ``exit-plan``: proposes a plan with ExitPlanMode, replies with its mode after;
  ``exit-plan-file`` writes the plan to a plans file first, as Qoder does;
- ``history``: replies with the session's earlier prompts;
- ``tasks``: keeps a task list (TaskCreate, TaskUpdate) and loads a skill;
- ``/compact``: compacts the session; ``auto-compact`` compacts it mid-reply;
- ``wait``: runs until interrupted, or until a message is sent into it
  (replies ``steered: <message>``);
- ``steer-late``: ends a moment later without taking messages sent meanwhile,
  which then run as the next response, as when one arrives just too late.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid
from pathlib import Path
from typing import Any

HOME = Path(os.environ.get("CLAUDE_FAKE_HOME") or Path.cwd() / ".claude-fake")
MODELS = [
    {
        "value": "default",
        "displayName": "Default (recommended)",
        "description": "Opus",
        "supportsEffort": True,
        "supportedEffortLevels": ["low", "medium", "high"],
        "supportsFastMode": True,
        # Qoder's field: the window it reports context usage against.
        "defaultContextWindow": 200000,
        # Qoder's: a thinking model's efforts, sent per request.
        "thinking_config": {
            "enabled": {"efforts": {"max": {}, "low": {}, "high": {"is_default": True}}}
        },
    },
    {
        "value": "haiku",
        "displayName": "Haiku",
        "description": "Fast and light",
        "supportsEffort": False,
        "supportsFastMode": False,
    },
]


def flag(name: str) -> str | None:
    """A flag's value, given as ``--flag value`` or ``--flag=value``."""
    args = sys.argv[1:]
    for index, arg in enumerate(args):
        if arg.startswith(f"{name}="):
            return arg.split("=", 1)[1]
        if arg == name and index + 1 < len(args):
            return args[index + 1]
    return None


class Fake:
    def __init__(self) -> None:
        self.next_id = 0
        # The prompt being answered: a message sent meanwhile goes into it.
        self.current: str | None = None
        self.steered: asyncio.Queue[str] = asyncio.Queue()
        self.deferred: list[str] = []
        self.pending: dict[str, asyncio.Future[Any]] = {}
        self.interrupted = asyncio.Event()
        # Sub-agents moved to the background, and those stopped (``stop_task``).
        self.backgrounded = asyncio.Event()
        self.stopped: list[str] = []
        self.mcp_ready = False
        self.model = flag("--model")
        self.mode = flag("--permission-mode") or "default"
        self.session: str | None = None
        self.entries: list[dict[str, Any]] = []
        resume = flag("--resume")
        if resume:
            source = json.loads((HOME / f"{resume}.json").read_text())
            if "--fork-session" in sys.argv:
                at = flag("--resume-session-at")
                cut = next((i for i, e in enumerate(source) if e["uuid"] == at), len(source) - 1)
                self.entries = source[: cut + 1]
            else:
                self.session, self.entries = resume, source

    def send(self, message: dict[str, Any]) -> None:
        sys.stdout.write(json.dumps(message) + "\n")
        sys.stdout.flush()

    async def ask(self, request: dict[str, Any]) -> Any:
        self.next_id += 1
        request_id = f"cli_{self.next_id}"
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        self.send({"type": "control_request", "request_id": request_id, "request": request})
        return await future

    def respond(self, request_id: str, response: dict[str, Any]) -> None:
        self.send(
            {
                "type": "control_response",
                "response": {"subtype": "success", "request_id": request_id, "response": response},
            }
        )

    def save(self) -> None:
        HOME.mkdir(parents=True, exist_ok=True)
        assert self.session
        (HOME / f"{self.session}.json").write_text(json.dumps(self.entries))

    async def handle(self, message: dict[str, Any]) -> None:
        kind = message.get("type")
        if kind == "control_response":
            response = message["response"]
            future = self.pending.pop(response["request_id"], None)
            if future is not None:
                future.set_result(response.get("response") or {"error": response.get("error")})
            return
        if kind == "control_request":
            request, request_id = message["request"], message["request_id"]
            subtype = request["subtype"]
            if subtype == "initialize":
                self.respond(
                    request_id,
                    {
                        "commands": [
                            {
                                "name": "review",
                                "description": "Review the changes",
                                "argumentHint": "[target]",
                            }
                        ],
                        "models": MODELS,
                        "account": account(),
                        "current_permission_mode": self.mode,
                        "claude_code_version": "9.9.9",
                    },
                )
            elif subtype == "set_model":
                self.model = request.get("model")
                self.respond(request_id, {})
            elif subtype == "set_permission_mode":
                self.mode = request.get("mode")
                self.respond(request_id, {})
            elif subtype == "interrupt":
                self.interrupted.set()
                self.respond(request_id, {})
            elif subtype == "rewind":
                target = request.get("user_message_id")
                cut = next(
                    (i for i, e in enumerate(self.entries) if e.get("user_uuid") == target), None
                )
                if cut is None:
                    self.respond(request_id, {"status": "error", "error": "not found"})
                else:
                    self.entries = self.entries[:cut]
                    self.save()
                    self.respond(request_id, {"status": "success", "scope": request.get("scope")})
            elif subtype == "background_tasks":
                self.backgrounded.set()
                self.respond(request_id, {"backgrounded": True})
            elif subtype == "stop_task":
                self.stopped.append(request.get("task_id"))
                self.respond(request_id, {})
            elif subtype == "get_context_usage":
                self.respond(request_id, {"contextWindow": {"usedPercentage": 10.0}})
            elif subtype == "get_usage_info":
                self.respond(request_id, {"totalUsagePercentage": 9.0})
            else:
                self.respond(request_id, {})
            return
        if kind == "user":
            content = message["message"]["content"]
            text = (
                content
                if isinstance(content, str)
                else " ".join(
                    block.get("text", "") for block in content if block.get("type") == "text"
                )
            )
            if self.current == "steer-late":
                self.deferred.append(text.strip())
            elif self.current is not None:
                self.replay(text.strip())
                self.steered.put_nowait(text.strip())
            else:
                asyncio.create_task(self.turn(text.strip()))

    def replay(self, text: str) -> str | None:
        """A message taken from stdin, sent back (``--replay-user-messages``)."""
        if "--replay-user-messages" not in sys.argv:
            return None
        return self.emit(
            "user", {"message": {"role": "user", "content": [{"type": "text", "text": text}]}}
        )

    def emit(self, kind: str, body: dict[str, Any], parent: str | None = None) -> str:
        message_uuid = uuid.uuid4().hex
        self.send(
            {
                "type": kind,
                **body,
                "parent_tool_use_id": parent,
                "session_id": self.session,
                "uuid": message_uuid,
            }
        )
        return message_uuid

    def text(self, text: str, parent: str | None = None) -> str:
        message_id = f"msg_{uuid.uuid4().hex[:8]}"
        self.emit(
            "stream_event",
            {"event": {"type": "message_start", "message": {"id": message_id}}},
            parent,
        )
        for chunk in (text[: len(text) // 2], text[len(text) // 2 :]):
            self.emit(
                "stream_event",
                {
                    "event": {
                        "type": "content_block_delta",
                        "delta": {"type": "text_delta", "text": chunk},
                    }
                },
                parent,
            )
        return self.emit(
            "assistant",
            {
                "message": {
                    "id": message_id,
                    "model": "fake",
                    "content": [{"type": "text", "text": text}],
                    # Per request; the result adds them up across the turn.
                    "usage": {
                        "input_tokens": 500,
                        "cache_read_input_tokens": 300,
                        "output_tokens": 20,
                    },
                }
            },
            parent,
        )

    def tool_use(self, name: str, args: dict[str, Any], parent: str | None = None) -> str:
        tool_id = f"toolu_{uuid.uuid4().hex[:8]}"
        self.emit(
            "assistant",
            {
                "message": {
                    "id": f"msg_{tool_id}",
                    "model": "fake",
                    "content": [{"type": "tool_use", "id": tool_id, "name": name, "input": args}],
                    "usage": {
                        "input_tokens": 400,
                        "cache_read_input_tokens": 300,
                        "output_tokens": 50,
                    },
                }
            },
            parent,
        )
        return tool_id

    def tool_result(
        self, tool_id: str, output: str, parent: str | None = None, error: bool = False
    ) -> None:
        self.emit(
            "user",
            {
                "message": {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": tool_id,
                            "content": output,
                            "is_error": error,
                        }
                    ],
                }
            },
            parent,
        )

    async def mcp(self, message: dict[str, Any]) -> Any:
        return await self.ask({"subtype": "mcp_message", "server_name": "cairnly", "message": message})

    async def mcp_handshake(self) -> None:
        """MCP's handshake with the SDK's in-process server, as Claude Code does once."""
        if self.mcp_ready:
            return
        await self.mcp(
            {
                "jsonrpc": "2.0",
                "id": 0,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": {"name": "claude-code", "version": "9.9.9"},
                },
            }
        )
        await self.mcp({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.mcp_ready = True

    async def permission(self, name: str, args: dict[str, Any], tool_id: str) -> dict[str, Any]:
        return await self.ask(
            {
                "subtype": "can_use_tool",
                "tool_name": name,
                "input": args,
                "tool_use_id": tool_id,
                "title": f"Claude wants to use {name}",
            }
        )

    async def turn(self, prompt: str) -> None:
        self.current = prompt
        if self.session is None:
            self.session = uuid.uuid4().hex
        earlier = [entry["prompt"] for entry in self.entries]
        self.emit(
            "system",
            {
                "subtype": "init",
                "cwd": os.getcwd(),
                "model": self.model,
                "permissionMode": self.mode,
            },
        )
        user_uuid = self.replay(prompt)
        terminal = "completed"
        last = None
        if prompt.endswith("prompt-report\n</user_request>") or prompt == "prompt-report":
            last = self.text(json.dumps({"prompt": prompt}))
        elif prompt == "hello":
            last = self.text("Hi from Claude")
        elif prompt == "settings":
            settings = flag("--settings")
            last = self.text(
                json.dumps(
                    {
                        "model": self.model,
                        "mode": self.mode,
                        "effort": flag("--effort"),
                        "thinking": [flag("--thinking"), flag("--thinking-display")],
                        "settings": json.loads(settings)
                        if settings and settings.startswith("{")
                        else settings,
                        "appended": "running inside Cairnly" in (flag("--append-system-prompt") or ""),
                        "cairnly_server": "cairnly" in (flag("--mcp-config") or ""),
                    }
                )
            )
        elif prompt.startswith("tool "):
            _, name, arguments = prompt.split(" ", 2)
            args = json.loads(arguments)
            tool_id = self.tool_use(f"mcp__cairnly__{name}", args)
            decision = await self.permission(f"mcp__cairnly__{name}", args, tool_id)
            if decision.get("behavior") == "allow":
                await self.mcp_handshake()
                listed = await self.ask(
                    {
                        "subtype": "mcp_message",
                        "server_name": "cairnly",
                        "message": {
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "tools/list",
                            "params": {},
                        },
                    }
                )
                names = [tool["name"] for tool in listed["mcp_response"]["result"]["tools"]]
                called = await self.ask(
                    {
                        "subtype": "mcp_message",
                        "server_name": "cairnly",
                        "message": {
                            "jsonrpc": "2.0",
                            "id": 2,
                            "method": "tools/call",
                            "params": {"name": name, "arguments": args},
                        },
                    }
                )
                output = " ".join(
                    block.get("text", "") for block in called["mcp_response"]["result"]["content"]
                )
                self.tool_result(tool_id, output)
                last = self.text(f"{len(names)} tools; {output}")
            else:
                self.tool_result(tool_id, "denied", error=True)
                last = self.text("denied")
        elif prompt.startswith("bash "):
            command = prompt.removeprefix("bash ")
            tool_id = self.tool_use("Bash", {"command": command})
            decision = await self.permission("Bash", {"command": command}, tool_id)
            allowed = decision.get("behavior") == "allow"
            self.tool_result(
                tool_id,
                "ran\n" if allowed else decision.get("message", "denied"),
                error=not allowed,
            )
            last = self.text(f"decision: {decision.get('behavior')}")
        elif prompt == "ask":
            args = {
                "questions": [
                    {
                        "question": "Which color?",
                        "header": "Color",
                        "options": [
                            {"label": "Red", "description": ""},
                            {"label": "Blue", "description": ""},
                        ],
                        "multiSelect": False,
                    }
                ]
            }
            tool_id = self.tool_use("AskUserQuestion", args)
            decision = await self.permission("AskUserQuestion", args, tool_id)
            answers = (decision.get("updatedInput") or {}).get("answers") or {}
            self.tool_result(tool_id, json.dumps(answers))
            last = self.text(f"picked: {answers.get('Which color?', 'nothing')}")
        elif prompt == "task":
            task = self.tool_use(
                "Task",
                {
                    "description": "Read the heading",
                    "prompt": "Read CONTEXT.md",
                    "subagent_type": "general-purpose",
                },
            )
            read = self.tool_use("Read", {"file_path": "/project/CONTEXT.md"}, parent=task)
            self.tool_result(read, "# Cairnly Context", parent=task)
            self.text("# Cairnly Context", parent=task)
            self.tool_result(task, [{"type": "text", "text": "The heading is # Cairnly Context"}])
            last = self.text("The sub-agent says: # Cairnly Context")
        elif prompt == "slow-task":
            task = self.tool_use("Task", {"description": "Count slowly", "prompt": "Count to 3"})
            self.emit(
                "system",
                {
                    "subtype": "task_started",
                    "task_id": "task_1",
                    "tool_use_id": task,
                    "description": "Count slowly",
                },
            )
            self.text("delegated")
            await self.backgrounded.wait()
            self.tool_result(task, "Async agent launched. It is running in the background.")
            interrupted = asyncio.create_task(self.interrupted.wait())
            steered = asyncio.create_task(self.steered.get())
            await asyncio.wait({interrupted, steered}, return_when=asyncio.FIRST_COMPLETED)
            interrupted.cancel()
            steered.cancel()
            if self.interrupted.is_set():
                self.interrupted.clear()
                self.text(f"stopped: {self.stopped}")
                self.result("aborted_streaming")
                self.current = None
                return
            self.text(f" steered: {steered.result()}")
            self.result("completed")
            self.current = "wake"
            await asyncio.sleep(0.3)
            self.text("three", parent=task)
            self.emit(
                "system",
                {
                    "subtype": "task_notification",
                    "task_id": "task_1",
                    "tool_use_id": task,
                    "status": "completed",
                    "summary": "Counted",
                    "output_file": "",
                },
            )
            last = self.text(" The sub-agent counted to three.")
        elif prompt == "exit-plan-file":
            path = HOME / "plans" / "brave-plan.md"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("# Plan: Tidy up\n\n1. Sort imports\n")
            tool_id = self.tool_use("Write", {"file_path": str(path), "content": "…"})
            self.tool_result(tool_id, "written")
            tool_id = self.tool_use("ExitPlanMode", {})
            decision = await self.permission("ExitPlanMode", {}, tool_id)
            self.tool_result(tool_id, decision.get("message") or "ok")
            last = self.text("presented")
        elif prompt == "exit-plan":
            plan = {"plan": "# Ship it\n\n1. Do it"}
            tool_id = self.tool_use("ExitPlanMode", plan)
            decision = await self.permission("ExitPlanMode", plan, tool_id)
            for update in decision.get("updatedPermissions") or []:
                if update.get("type") == "setMode":
                    self.mode = update["mode"]
            self.tool_result(tool_id, decision.get("message") or "ok")
            last = self.text(f"mode now {self.mode}")
        elif prompt == "history":
            last = self.text(json.dumps(earlier))
        elif prompt == "tasks":
            for number, subject in enumerate(("Write tests", "Ship it"), start=1):
                tool_id = self.tool_use("TaskCreate", {"subject": subject, "description": ""})
                self.tool_result(tool_id, f"Task #{number} created successfully: {subject}")
            tool_id = self.tool_use("TaskUpdate", {"taskId": "1", "status": "in_progress"})
            self.tool_result(tool_id, "Updated task #1 status")
            tool_id = self.tool_use("Skill", {"skill": "pdf"})
            self.tool_result(tool_id, "Launching skill: pdf")
            last = self.text("tracked")
        elif prompt in {"/compact", "auto-compact"}:
            trigger = "manual" if prompt == "/compact" else "auto"
            self.emit(
                "system",
                {
                    "subtype": "compact_boundary",
                    "compact_metadata": {"trigger": trigger, "pre_tokens": 12000},
                },
            )
            if trigger == "auto":
                last = self.text("kept going")
        elif prompt == "wait":
            self.text("waiting")
            interrupted = asyncio.create_task(self.interrupted.wait())
            steered = asyncio.create_task(self.steered.get())
            await asyncio.wait({interrupted, steered}, return_when=asyncio.FIRST_COMPLETED)
            interrupted.cancel()
            steered.cancel()
            if self.interrupted.is_set():
                self.interrupted.clear()
                terminal = "aborted_streaming"
            else:
                last = self.text(f"steered: {steered.result()}")
        elif prompt == "steer-late":
            self.text("finishing")
            await asyncio.sleep(1.5)
            last = self.text(" done")
        else:
            last = self.text(f"Echo: {prompt}")
        if last is not None:
            self.entries.append({"prompt": prompt, "uuid": last, "user_uuid": user_uuid})
            self.save()
        self.result(terminal)
        self.current = None
        if self.deferred:
            asyncio.create_task(self.turn(self.deferred.pop(0)))

    def result(self, terminal: str) -> None:
        self.send(
            {
                "type": "result",
                "subtype": "success",
                "duration_ms": 1,
                "duration_api_ms": 1,
                "is_error": False,
                "num_turns": 1,
                "session_id": self.session,
                "usage": {"input_tokens": 900, "cache_read_input_tokens": 300},
                "modelUsage": {"fake": {"contextWindow": 200000}},
                "terminal_reason": terminal,
                "uuid": uuid.uuid4().hex,
            }
        )


async def main() -> None:
    fake = Fake()
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=1 << 24)
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    tasks = set()
    while line := await reader.readline():
        if line.strip():
            task = asyncio.create_task(fake.handle(json.loads(line)))
            tasks.add(task)
            task.add_done_callback(tasks.discard)


def account() -> dict[str, Any]:
    """The account Claude Code reports at startup; newer versions drop ``tokenSource``."""
    if os.environ.get("CLAUDE_FAKE_SIGNED_OUT"):
        return {"tokenSource": "none"}
    if os.environ.get("CLAUDE_FAKE_NEW_ACCOUNT"):
        return {"email": "user@example.com", "subscriptionType": "Claude Max"}
    return {"tokenSource": "claude.ai", "subscriptionType": "max", "userId": "user-1"}


if __name__ == "__main__":
    if sys.argv[1:] in (["-v"], ["--version"]):
        print("9.9.9 (Claude Code)")
        sys.exit(0)
    if sys.argv[1:3] == ["auth", "status"]:
        # Older CLIs have no such command.
        if os.environ.get("CLAUDE_FAKE_NO_AUTH_STATUS"):
            print("error: unknown command 'auth'", file=sys.stderr)
            sys.exit(1)
        print(json.dumps({"loggedIn": not os.environ.get("CLAUDE_FAKE_SIGNED_OUT")}))
        sys.exit(0)
    asyncio.run(main())
