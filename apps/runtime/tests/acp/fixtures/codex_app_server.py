"""A stand-in for ``codex app-server``: the slice of its JSON-RPC protocol Cairnly uses.

Messages are the real protocol's shapes (``codex app-server
generate-json-schema --experimental``). Threads persist in ``CODEX_FAKE_HOME``
so a second process can resume one, as Codex's own do. A turn's prompt picks
what the fake does:

- ``hello``: a streamed reply;
- ``tool <name> <json>``: calls a dynamic tool and replies with its result;
- ``run <command>``: asks to run a command and replies with the decision;
- ``edit <path>``: asks to change a file and replies with the decision;
- ``ask``: asks the user a question and replies with the answer;
- ``settings``: replies with the turn's settings and the thread's setup;
- ``plan``: sends a plan update;
- ``propose``: in Codex's Plan mode, proposes a plan (a ``plan`` item);
- ``spawn``: runs one of Codex's own sub-agents in a child thread;
- ``history``: replies with the prompts of the thread's earlier turns;
- ``wait``: runs until interrupted, or until a message is steered in.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid
from pathlib import Path
from typing import Any

HOME = Path(os.environ.get("CODEX_FAKE_HOME") or Path.cwd() / ".codex-fake")
MODELS = [
    {
        "id": "gpt-fast",
        "model": "gpt-fast",
        "displayName": "GPT Fast",
        "description": "Quick",
        "hidden": False,
        "isDefault": True,
        "defaultReasoningEffort": "low",
        "serviceTiers": [
            {"id": "priority", "name": "Fast", "description": "Faster, at a higher rate"}
        ],
        "supportedReasoningEfforts": [
            {"reasoningEffort": "low", "description": "Fast"},
            {"reasoningEffort": "high", "description": "Thorough"},
        ],
    },
    {
        "id": "gpt-deep",
        "model": "gpt-deep",
        "displayName": "GPT Deep",
        "description": "Careful",
        "hidden": False,
        "isDefault": False,
        "defaultReasoningEffort": "high",
        "supportedReasoningEfforts": [{"reasoningEffort": "high", "description": "Thorough"}],
    },
    {"id": "gpt-hidden", "displayName": "Hidden", "hidden": True, "supportedReasoningEfforts": []},
]


class Fake:
    def __init__(self) -> None:
        self.next_id = 0
        self.pending: dict[int, asyncio.Future[Any]] = {}
        self.threads: dict[str, dict[str, Any]] = {}
        self.interrupted: dict[str, asyncio.Event] = {}
        # What ``turn/steer`` added to each turn.
        self.steered: dict[str, list[str]] = {}
        self.out = sys.stdout

    def send(self, message: dict[str, Any]) -> None:
        self.out.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        self.out.flush()

    def notify(self, method: str, params: dict[str, Any]) -> None:
        self.send({"method": method, "params": params})

    async def ask(self, method: str, params: dict[str, Any]) -> Any:
        self.next_id += 1
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self.pending[self.next_id] = future
        self.send({"id": self.next_id, "method": method, "params": params})
        return await future

    def save(self, thread_id: str) -> None:
        HOME.mkdir(parents=True, exist_ok=True)
        (HOME / f"{thread_id}.json").write_text(json.dumps(self.threads[thread_id]))

    def load(self, thread_id: str) -> dict[str, Any]:
        path = HOME / f"{thread_id}.json"
        if thread_id not in self.threads:
            if not path.exists():
                raise KeyError(thread_id)
            self.threads[thread_id] = json.loads(path.read_text())
        return self.threads[thread_id]

    async def handle(self, message: dict[str, Any]) -> None:
        method, params = message.get("method"), message.get("params") or {}
        if method is None:
            future = self.pending.pop(message["id"], None)
            if future is not None:
                future.set_result(message.get("result", message.get("error")))
            return
        if "id" not in message:
            return
        try:
            result = await self.answer(method, params)
            self.send({"id": message["id"], "result": result})
        except KeyError as missing:
            self.send(
                {"id": message["id"], "error": {"code": -32600, "message": f"no thread {missing}"}}
            )

    async def answer(self, method: str, params: dict[str, Any]) -> Any:
        if method == "initialize":
            assert params["capabilities"]["experimentalApi"] is True
            return {"userAgent": "cairnly/9.9.9 (Fake)", "codexHome": str(HOME)}
        if method == "model/list":
            return {"data": MODELS, "nextCursor": None}
        if method == "account/login/start":
            assert params == {"type": "chatgptDeviceCode"}

            async def complete() -> None:
                # The user enters the code; Codex saves the login.
                await asyncio.sleep(0.2)
                HOME.mkdir(parents=True, exist_ok=True)
                (HOME / "signed-in").write_text("yes")
                self.notify("account/login/completed", {"loginId": "login-1", "success": True})

            asyncio.create_task(complete())
            return {
                "type": "chatgptDeviceCode",
                "loginId": "login-1",
                "verificationUrl": "https://auth.example/device",
                "userCode": "ABCD-1234",
            }
        if method == "account/rateLimits/read":
            return {
                "rateLimits": {
                    "primary": {
                        "usedPercent": 20,
                        "windowDurationMins": 300,
                        "resetsAt": 1800000000,
                    },
                    "secondary": {
                        "usedPercent": 55,
                        "windowDurationMins": 10080,
                        "resetsAt": 1800500000,
                    },
                }
            }
        if method == "account/read":
            signed_in = not os.environ.get("CODEX_FAKE_SIGNED_OUT") or (HOME / "signed-in").exists()
            return {
                "account": {"type": "chatgpt", "email": "a@b.c"} if signed_in else None,
                "requiresOpenaiAuth": True,
            }
        if method == "thread/start":
            thread_id = uuid.uuid4().hex
            self.threads[thread_id] = {
                "developerInstructions": params.get("developerInstructions"),
                "tools": [tool["name"] for tool in params.get("dynamicTools") or []],
                "starts": 1,
                "turns": [],
            }
            self.save(thread_id)
            return {"thread": {"id": thread_id}, "model": "gpt-fast"}
        if method == "thread/resume":
            thread = self.load(params["threadId"])
            thread["resumed"] = thread.get("resumed", 0) + 1
            thread["developerInstructions"] = params.get("developerInstructions")
            self.save(params["threadId"])
            return {"thread": {"id": params["threadId"]}, "model": "gpt-fast"}
        if method == "thread/fork":
            source = self.load(params["threadId"])
            turns = source.get("turns", [])
            last = next(
                i for i, (turn_id, _) in enumerate(turns) if turn_id == params["lastTurnId"]
            )
            thread_id = uuid.uuid4().hex
            self.threads[thread_id] = {
                **source,
                "turns": turns[: last + 1],
                "forkedFrom": params["threadId"],
                "developerInstructions": params.get("developerInstructions"),
            }
            self.save(thread_id)
            return {"thread": {"id": thread_id, "forkedFromId": params["threadId"]}}
        if method == "thread/compact/start":
            asyncio.create_task(self.compact(params["threadId"]))
            return {}
        if method == "turn/start":
            turn_id = uuid.uuid4().hex
            self.interrupted[turn_id] = asyncio.Event()
            asyncio.create_task(self.run_turn(params, turn_id))
            return {"turn": {"id": turn_id, "status": "inProgress", "items": []}}
        if method == "turn/steer":
            text = "".join(item.get("text", "") for item in params["input"])
            self.steered.setdefault(params["expectedTurnId"], []).append(text)
            self.interrupted[params["expectedTurnId"]].set()
            return {"turnId": params["expectedTurnId"]}
        if method == "turn/interrupt":
            self.interrupted[params["turnId"]].set()
            return {}
        raise KeyError(method)

    def item(self, kind: str, thread: str, turn: str, item: dict[str, Any]) -> None:
        self.notify(kind, {"threadId": thread, "turnId": turn, "item": item})

    def reply(self, thread: str, turn: str, text: str) -> None:
        item_id = uuid.uuid4().hex
        self.item("item/started", thread, turn, {"type": "agentMessage", "id": item_id, "text": ""})
        for chunk in (text[: len(text) // 2], text[len(text) // 2 :]):
            self.notify(
                "item/agentMessage/delta",
                {"threadId": thread, "turnId": turn, "itemId": item_id, "delta": chunk},
            )
        self.item(
            "item/completed", thread, turn, {"type": "agentMessage", "id": item_id, "text": text}
        )

    async def compact(self, thread: str) -> None:
        """Codex compacts a thread in a turn of its own."""
        turn = uuid.uuid4().hex
        item = {"type": "contextCompaction", "id": uuid.uuid4().hex}
        self.notify(
            "turn/started", {"threadId": thread, "turn": {"id": turn, "status": "inProgress"}}
        )
        self.item("item/started", thread, turn, item)
        self.item("item/completed", thread, turn, item)
        self.notify(
            "turn/completed",
            {"threadId": thread, "turn": {"id": turn, "status": "completed", "items": []}},
        )

    async def run_turn(self, params: dict[str, Any], turn: str) -> None:
        thread = params["threadId"]
        prompt = "".join(item.get("text", "") for item in params["input"] if item["type"] == "text")
        # Cairnly's handover wraps the user's words; the command is what they typed.
        if "<user_request>" in prompt:
            prompt = prompt.split("<user_request>", 1)[1].split("</user_request>", 1)[0]
        prompt = prompt.strip()
        status = "completed"
        record = self.load(thread)
        earlier = [text for _, text in record.setdefault("turns", [])]
        record["turns"].append((turn, prompt))
        self.save(thread)
        self.notify(
            "turn/started", {"threadId": thread, "turn": {"id": turn, "status": "inProgress"}}
        )
        if prompt == "hello":
            self.reply(thread, turn, "Hi from Codex")
        elif prompt.startswith("tool "):
            _, name, arguments = prompt.split(" ", 2)
            call_id = f"exec-{uuid.uuid4().hex[:8]}"
            item = {
                "type": "dynamicToolCall",
                "id": call_id,
                "tool": name,
                "arguments": json.loads(arguments),
                "status": "inProgress",
            }
            self.item("item/started", thread, turn, item)
            result = await self.ask(
                "item/tool/call",
                {
                    "threadId": thread,
                    "turnId": turn,
                    "callId": call_id,
                    "tool": name,
                    "arguments": json.loads(arguments),
                },
            )
            item.update(
                status="completed", contentItems=result["contentItems"], success=result["success"]
            )
            self.item("item/completed", thread, turn, item)
            self.reply(thread, turn, " | ".join(c.get("text", "") for c in result["contentItems"]))
        elif prompt.startswith("run "):
            command = prompt.removeprefix("run ")
            item_id = f"exec-{uuid.uuid4().hex[:8]}"
            item = {
                "type": "commandExecution",
                "id": item_id,
                "command": f"/bin/zsh -lc {json.dumps(command)}",
                "cwd": "/project",
                "commandActions": [{"type": "unknown", "command": command}],
                "status": "inProgress",
            }
            self.item("item/started", thread, turn, item)
            answer = await self.ask(
                "item/commandExecution/requestApproval",
                {
                    "threadId": thread,
                    "turnId": turn,
                    "itemId": item_id,
                    "command": item["command"],
                    "cwd": "/project",
                    "reason": "Checks the tree",
                },
            )
            decision = answer["decision"]
            ran = decision == "accept"
            item.update(
                status="completed" if ran else "declined",
                aggregatedOutput="ran\n" if ran else None,
                exitCode=0 if ran else None,
            )
            self.item("item/completed", thread, turn, item)
            self.reply(thread, turn, f"decision: {decision}")
        elif prompt.startswith("edit "):
            path = prompt.removeprefix("edit ")
            item_id = uuid.uuid4().hex
            item = {
                "type": "fileChange",
                "id": item_id,
                "status": "inProgress",
                "changes": [
                    {
                        "path": path,
                        "kind": {"type": "update"},
                        "diff": "@@ -1 +1 @@\n-old line\n+new line\n",
                    }
                ],
            }
            self.item("item/started", thread, turn, item)
            answer = await self.ask(
                "item/fileChange/requestApproval",
                {"threadId": thread, "turnId": turn, "itemId": item_id},
            )
            item["status"] = "completed" if answer["decision"] == "accept" else "declined"
            self.item("item/completed", thread, turn, item)
            self.reply(thread, turn, f"decision: {answer['decision']}")
        elif prompt == "ask":
            answer = await self.ask(
                "item/tool/requestUserInput",
                {
                    "threadId": thread,
                    "turnId": turn,
                    "itemId": "ask-1",
                    "isBlocking": True,
                    "questions": [
                        {
                            "id": "color",
                            "header": "Color",
                            "question": "Which color?",
                            "options": [
                                {"label": "Red", "description": ""},
                                {"label": "Blue", "description": ""},
                            ],
                        }
                    ],
                },
            )
            picked = answer.get("answers", {}).get("color", {}).get("answers", [])
            self.reply(thread, turn, f"picked: {', '.join(picked) or 'nothing'}")
        elif prompt == "settings":
            setup = self.load(thread)
            self.reply(
                thread,
                turn,
                json.dumps(
                    {
                        "turn": {
                            k: params.get(k)
                            for k in (
                                "model",
                                "effort",
                                "approvalPolicy",
                                "approvalsReviewer",
                                "sandboxPolicy",
                                "serviceTierForTurn",
                            )
                        },
                        "collaborationMode": params.get("collaborationMode"),
                        "summary": params.get("summary"),
                        "instructions": bool(setup.get("developerInstructions")),
                        "tools": setup.get("tools"),
                        "resumed": setup.get("resumed", 0),
                    }
                ),
            )
        elif prompt == "propose":
            mode = (params.get("collaborationMode") or {}).get("mode")
            if mode == "plan":
                item_id = uuid.uuid4().hex
                self.item("item/started", thread, turn, {"type": "plan", "id": item_id, "text": ""})
                self.item(
                    "item/completed",
                    thread,
                    turn,
                    {"type": "plan", "id": item_id, "text": "# Ship it\n\n1. Write\n2. Test"},
                )
            else:
                self.reply(thread, turn, f"not planning ({mode})")
        elif prompt == "plan":
            self.notify(
                "turn/plan/updated",
                {
                    "threadId": thread,
                    "turnId": turn,
                    "plan": [
                        {"step": "Read", "status": "completed"},
                        {"step": "Write", "status": "inProgress"},
                    ],
                },
            )
            self.notify(
                "thread/tokenUsage/updated",
                {
                    "threadId": thread,
                    "turnId": turn,
                    "tokenUsage": {
                        "last": {"totalTokens": 1200},
                        "total": {"totalTokens": 1200},
                        "modelContextWindow": 200000,
                    },
                },
            )
            self.reply(thread, turn, "planned")
        elif prompt == "spawn":
            # As Codex 0.165 reports a sub-agent: activity items in this thread,
            # the child's own work in its thread.
            child = uuid.uuid4().hex
            started = {
                "type": "subAgentActivity",
                "id": "call_spawn",
                "kind": "started",
                "agentThreadId": child,
                "agentPath": "/root/first_heading",
            }
            self.item("item/started", thread, turn, started)
            self.item("item/completed", thread, turn, started)
            run = {
                "type": "commandExecution",
                "id": "exec-child",
                "command": "/bin/zsh -lc 'head -n 40 CONTEXT.md'",
                "commandActions": [{"type": "read", "path": "/project/CONTEXT.md"}],
                "status": "inProgress",
            }
            self.item("item/started", child, "child-turn", run)
            self.item(
                "item/completed",
                child,
                "child-turn",
                {
                    **run,
                    "status": "completed",
                    "aggregatedOutput": "# Cairnly Context\n",
                    "exitCode": 0,
                },
            )
            self.reply(child, "child-turn", "# Cairnly Context")
            self.notify(
                "turn/completed",
                {"threadId": child, "turn": {"id": "child-turn", "status": "completed"}},
            )
            done = {**started, "id": "subagent-completed", "kind": "completed"}
            self.item("item/started", thread, turn, done)
            self.item("item/completed", thread, turn, done)
            self.reply(thread, turn, "The sub-agent reported: # Cairnly Context")
        elif prompt == "history":
            self.reply(thread, turn, json.dumps(earlier))
        elif prompt == "wait":
            self.reply(thread, turn, "waiting")
            await self.interrupted[turn].wait()
            if turn in self.steered:
                self.reply(thread, turn, "steered: " + " | ".join(self.steered[turn]))
            else:
                status = "interrupted"
        else:
            self.reply(thread, turn, f"Echo: {prompt}")
        self.notify(
            "turn/completed",
            {"threadId": thread, "turn": {"id": turn, "status": status, "items": []}},
        )


async def main() -> None:
    fake = Fake()
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    tasks = set()
    while line := await reader.readline():
        task = asyncio.create_task(fake.handle(json.loads(line)))
        tasks.add(task)
        task.add_done_callback(tasks.discard)


if __name__ == "__main__":
    assert sys.argv[1:] == ["app-server"], sys.argv
    asyncio.run(main())
