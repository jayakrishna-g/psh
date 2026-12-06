#!/usr/bin/env python3
"""Drive a real chat turn against a running cairnly daemon and report what happened.

This goes the whole way round: HTTP to create the workspace and chat, Socket.IO
to send the prompt, the runtime's own agent loop, the real LLM provider (a fake
OpenAI-compatible server), and the real filesystem underneath.
"""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from pathlib import Path
from typing import Any

import httpx
import socketio

RUNTIME = os.environ.get("CAIRNLY_URL", "http://127.0.0.1:8801")
API = f"{RUNTIME}/api"
SCRIPT_PATH = os.environ.get("FAKE_LLM_SCRIPT", "/tmp/fake_llm_script.json")
LLM_LOG = os.environ.get("FAKE_LLM_LOG", "/tmp/fake_llm_log.jsonl")
LLM_ID = "fakeprov/fake-model"


async def run_turn(workspace: Path, prompt: str, auto_mode: bool, script: dict, timeout: float = 90.0, harness_mode: str = "edit") -> dict[str, Any]:
    Path(SCRIPT_PATH).write_text(json.dumps(script))
    Path(LLM_LOG).write_text("")

    async with httpx.AsyncClient(timeout=30) as http:
        ws = (await http.post(f"{API}/workspaces", json={
            "workspace_root": str(workspace), "name": workspace.name})).json()
        wid = ws["workspace_id"]
        chat = (await http.post(f"{API}/workspaces/{wid}/chats", json={
            "title": "auto mode run",
            "composer_preferences": {
                "mode": harness_mode, "llm_id": LLM_ID, "auto_mode": auto_mode},
        })).json()
        cid = chat["chat_id"]
        stored = chat["composer_preferences"]["auto_mode"]
        # `dangerous-edit` clears the preference server-side: that mode asks for
        # nothing, so there is no approval for a reviewer to stand in for and
        # the schema refuses to record a posture it would not honour.
        expected = auto_mode and harness_mode != "dangerous-edit"
        assert stored is expected, chat["composer_preferences"]

    events: list[tuple[str, dict]] = []
    done = asyncio.Event()
    sio = socketio.AsyncClient(logger=False, engineio_logger=False)

    @sio.on("*")
    async def catch_all(event: str, data: Any = None) -> None:
        events.append((event, data if isinstance(data, dict) else {"raw": data}))
        if event in ("stream_end", "stream_error"):
            done.set()
        if event == "stream_status" and isinstance(data, dict):
            if data.get("status") in ("done", "error", "awaiting_client"):
                done.set()

    await sio.connect(RUNTIME, socketio_path="/socket.io", transports=["websocket"], wait_timeout=20)
    await sio.emit("join_chat", {"chat_id": cid}, callback=lambda ack: None)
    await asyncio.sleep(0.5)

    ack: dict = {}

    def on_ack(data: Any) -> None:
        ack.update(data or {})

    await sio.emit("prompt", {
        "type": "prompt", "chat_id": cid,
        "submission_id": f"sub_{uuid.uuid4().hex}",
        "prompt": prompt, "harness_mode": harness_mode, "llm_id": LLM_ID,
    }, callback=on_ack)

    try:
        await asyncio.wait_for(done.wait(), timeout=timeout)
    except TimeoutError:
        pass
    await asyncio.sleep(1.5)
    await sio.disconnect()

    llm_calls = []
    for line in Path(LLM_LOG).read_text().splitlines():
        if line.strip():
            llm_calls.append(json.loads(line))
    return {"ack": ack, "events": events, "llm_calls": llm_calls,
            "workspace_id": wid, "chat_id": cid}


def summarise(result: dict, workspace: Path, markers: list[str]) -> None:
    roles = [c["role"] for c in result["llm_calls"]]
    print(f"    LLM calls        : {roles or '(none)'}")
    tool_events = [e for e, d in result["events"] if "tool" in e.lower()]
    print(f"    tool events      : {sorted(set(tool_events)) or '(none)'}")
    approvals = [d for e, d in result["events"] if "approval" in e.lower()]
    print(f"    approval events  : {len(approvals)}")
    for m in markers:
        print(f"    {m} exists : {(workspace / m).exists()}")
    texts = []
    for _event, d in result["events"]:
        for key in ("content", "text", "delta", "message"):
            v = d.get(key) if isinstance(d, dict) else None
            if isinstance(v, str) and "Blocked by auto mode" in v:
                texts.append(v.splitlines()[0])
    if texts:
        print(f"    denial surfaced  : {texts[0][:90]}")
