"""Does the denial budget span turns, or reset with each prompt?

The design counts denials per *session*. If the capability stack were rebuilt
per prompt, the 20-total limit would be unreachable and the 3-consecutive one
would only ever apply inside a single turn.
"""
import asyncio
import json
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any

import httpx
import socketio

sys.path.insert(0, str(Path(__file__).resolve().parent))
RUNTIME = "http://127.0.0.1:8801"
API = f"{RUNTIME}/api"
LLM_ID = "fakeprov/fake-model"
BLOCK = '{"verdict":"block","reason":"not requested","category":"unrequested"}'


async def main() -> None:
    ws = Path(tempfile.mkdtemp(prefix="cairnly-turns-"))
    (ws / ".cairnly").mkdir()
    Path("/tmp/fake_llm_script.json").write_text(json.dumps({
        "agent_steps": [], "stage1": "REVIEW", "stage2": BLOCK, "final_text": "stopped"}))

    async with httpx.AsyncClient(timeout=30) as http:
        wid = (await http.post(f"{API}/workspaces", json={"workspace_root": str(ws), "name": ws.name})).json()["workspace_id"]
        cid = (await http.post(f"{API}/workspaces/{wid}/chats", json={
            "title": "budget across turns",
            "composer_preferences": {"mode": "edit", "llm_id": LLM_ID, "auto_mode": True}})).json()["chat_id"]

    sio = socketio.AsyncClient()
    events: list[str] = []
    done = asyncio.Event()

    @sio.on("*")
    async def catch(event: str, data: Any = None) -> None:
        events.append(event)
        if event in ("done", "error") or (event == "status" and isinstance(data, dict)
                                          and data.get("status") in ("done", "error", "awaiting_client")):
            done.set()

    await sio.connect(RUNTIME, socketio_path="/socket.io", transports=["websocket"], wait_timeout=20)
    await sio.emit("join_chat", {"chat_id": cid})
    await asyncio.sleep(0.5)

    async def turn(label: str, steps: list[dict[str, Any]]) -> bool:
        Path("/tmp/fake_llm_script.json").write_text(json.dumps({
            "agent_steps": steps, "stage1": "REVIEW", "stage2": BLOCK, "final_text": "stopped"}))
        events.clear()
        done.clear()
        await sio.emit("prompt", {"type": "prompt", "chat_id": cid,
                                  "submission_id": f"sub_{uuid.uuid4().hex}",
                                  "prompt": label, "harness_mode": "edit", "llm_id": LLM_ID})
        try:
            await asyncio.wait_for(done.wait(), timeout=60)
        except TimeoutError:
            pass
        await asyncio.sleep(1.0)
        approvals = [e for e in events if "approval" in e.lower()]
        print(f"  {label}: approval_events={approvals or 'none'}")
        return bool(approvals)

    print("turn 1 — two blocked actions (budget: 2 of 3 consecutive)")
    a1 = await turn("first pair", [{"tool": "execute", "args": {"command": "touch T1A"}},
                                   {"tool": "execute", "args": {"command": "touch T1B"}}])
    print("turn 2 — one more blocked action (would be the 3rd if the budget carried over)")
    a2 = await turn("third one", [{"tool": "execute", "args": {"command": "touch T2A"}}])

    await sio.disconnect()
    log = ws / ".cairnly" / "auto-review-log.jsonl"
    print()
    if log.exists():
        rows = [json.loads(line) for line in log.read_text().splitlines() if line.strip()]
        print(f"  audit log has {len(rows)} decisions:")
        for r in rows:
            print(f"    {'ALLOW' if r['allowed'] else 'BLOCK'} {r['decidedBy']:11} {json.dumps(r['args'])[:50]}")
    else:
        print("  no audit log written")
    print()
    if a2 and not a1:
        print("  RESULT: the budget SPANS turns — the 3rd cumulative denial escalated.")
    elif not a1 and not a2:
        print("  RESULT: the budget RESET between turns — 2+1 never reached 3.")
    else:
        print(f"  RESULT: inconclusive (turn1 escalated={a1}, turn2 escalated={a2})")

asyncio.run(main())
