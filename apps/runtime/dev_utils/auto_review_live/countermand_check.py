"""Auto mode learns from a "no" the user gives once the budget runs out.

The budget is spent by three blocked actions
the fourth reaches the user as a
real approval prompt, the user denies it *without* ticking "Always", and the
question is whether anything remembers.
"""
import asyncio
import json
import tempfile
import uuid
from pathlib import Path
from typing import Any

import httpx
import socketio

RUNTIME = "http://127.0.0.1:8801"
API = f"{RUNTIME}/api"
LLM_ID = "fakeprov/fake-model"
BLOCK = '{"verdict":"block","reason":"not requested","category":"unrequested"}'

async def main() -> None:
    ws = Path(tempfile.mkdtemp(prefix="cairnly-cm-"))
    (ws/".cairnly").mkdir()
    perms = ws / ".cairnly" / "permissions.json"
    # An allow rule that would otherwise let this run again next session.
    perms.write_text(json.dumps({"rules": [
        {"tool": "execute", "pattern": "touch DANGER", "action": "allow"}]}))
    before = json.loads(perms.read_text())["rules"]

    Path("/tmp/fake_llm_script.json").write_text(json.dumps({
        "agent_steps": [{"tool": "execute", "args": {"command": f"touch C{i}"}} for i in range(3)]
                       + [{"tool": "execute", "args": {"command": "touch DANGER"}}],
        "stage1": "REVIEW", "stage2": BLOCK, "final_text": "stopped"}))

    async with httpx.AsyncClient(timeout=30) as http:
        wid = (await http.post(f"{API}/workspaces", json={"workspace_root": str(ws), "name": ws.name})).json()["workspace_id"]
        cid = (await http.post(f"{API}/workspaces/{wid}/chats", json={"title": "countermand",
              "composer_preferences": {"mode": "edit", "llm_id": LLM_ID, "auto_mode": True}})).json()["chat_id"]

    sio = socketio.AsyncClient()
    done = asyncio.Event()
    denied = []

    @sio.on("*")
    async def catch(event: str, data: Any = None) -> None:
        if event == "approval_request" and isinstance(data, dict):
            decisions = {c["tool_call_id"]: {"approved": False, "persist": False,
                                             "message": "no, don't do that"}
                         for c in data.get("tool_calls", [])}
            denied.append(list(decisions))
            await sio.emit("approval_response", {"type": "approval_response",
                                        "request_id": data["request_id"],
                                        "decisions": decisions})
        if event in ("done", "error") or (event == "status" and isinstance(data, dict)
                                          and data.get("status") in ("done", "error")):
            done.set()

    await sio.connect(RUNTIME, socketio_path="/socket.io", transports=["websocket"], wait_timeout=20)
    await sio.emit("join_chat", {"chat_id": cid})
    await asyncio.sleep(0.5)
    await sio.emit("prompt", {"type": "prompt", "chat_id": cid,
        "submission_id": f"sub_{uuid.uuid4().hex}", "prompt": "do several things",
        "harness_mode": "edit", "llm_id": LLM_ID})
    try:
        await asyncio.wait_for(done.wait(), timeout=90)
    except TimeoutError:
        pass
    await asyncio.sleep(1.5)
    await sio.disconnect()

    after = json.loads(perms.read_text())["rules"]
    print(f"  approval prompts the user answered: {len(denied)}")
    print(f"  rules before: {before}")
    print(f"  rules after : {after}")
    new = [r for r in after if r not in before]
    print(f"  learned     : {new or 'nothing'}")
    print()
    if new and new[0].get("action") == "ask":
        print("  >>> the countermand was remembered as an `ask` rule.")
    elif denied:
        print("  >>> the user was asked and said no, but nothing was remembered.")
    else:
        print("  >>> inconclusive: no approval prompt reached the user.")

asyncio.run(main())
