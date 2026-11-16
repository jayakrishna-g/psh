"""Loopback-only chat transport fixture using Runtime's Python Socket.IO stack.

No LLM or Runtime data is involved. In particular, namespace CONNECT handling
is the real python-socketio implementation, which rejects duplicate handshakes.
"""

import asyncio
import json
import socket

import socketio
import uvicorn
from fastapi import FastAPI, Request

events = []
streams = {}
faults = {}
fault_changed = {}
pending_acks = {}
connected_sids = set()
api = FastAPI()


async def allow_ack(chat_id, operation):
    while faults.get(chat_id, {}).get("hold_" + operation):
        await fault_changed.setdefault(chat_id, asyncio.Event()).wait()
    return not faults.get(chat_id, {}).get("ignore_" + operation)


class ObservedServer(socketio.AsyncServer):
    async def _handle_event_internal(self, server, sid, eio_sid, data, namespace, id):
        chat_id = (data[1] or {}).get("chat_id") if len(data) > 1 and isinstance(data[1], dict) else None
        pending = pending_acks.setdefault(chat_id, set())
        task = asyncio.current_task()
        pending.add(task)
        try:
            await super()._handle_event_internal(server, sid, eio_sid, data, namespace, id)
        finally:
            pending.discard(task)

    async def _handle_connect(self, eio_sid, namespace, data):
        duplicate = self.manager.sid_from_eio_sid(eio_sid, namespace or "/") is not None
        events.append({"event": "handshake", "engine": eio_sid, "duplicate": duplicate})
        # Make the transport-open / namespace-connected window deterministic.
        await asyncio.sleep(0.02)
        return await super()._handle_connect(eio_sid, namespace, data)


sio = ObservedServer(async_mode="asgi", cors_allowed_origins=[])


@sio.event
async def connect(sid, environ, auth):
    if (auth or {}).get("token") == "reject":
        raise socketio.exceptions.ConnectionRefusedError("Unauthorized", {"code": "unauthorized"})
    events.append({"event": "connect", "sid": sid})
    connected_sids.add(sid)


@sio.event
async def disconnect(sid, reason=None):
    connected_sids.discard(sid)


@sio.on("join_chat")
async def join_chat(sid, data):
    chat_id = data["chat_id"]
    events.append({"event": "join", "chat": chat_id})
    if not await allow_ack(chat_id, "join"):
        return sio.not_handled
    await sio.enter_room(sid, chat_id)
    snapshot = streams.get(chat_id)
    return {
        "status": "joined",
        "active_stream_id": snapshot["stream_id"] if snapshot else None,
        "snapshot": snapshot,
    }


@sio.on("prompt")
async def prompt(sid, data):
    chat_id = data["chat_id"]
    events.append({"event": "prompt", "chat": chat_id})
    meta = {
        "chat_id": chat_id,
        "stream_id": "stream-" + chat_id,
        "submission_id": data.get("submission_id"),
        "user_message_id": "user-" + chat_id,
    }
    streams[chat_id] = {
        **meta,
        "type": "stream_snapshot",
        "status": "streaming",
        "seq": 1,
        "prompt_committed": True,
        "assistant_content": "Recovered progress",
        "assistant_parts": [{"type": "text", "content": "Recovered progress"}],
    }
    if data["prompt"] == "drop-before-commit-ack":
        # Runtime has committed, but the client loses both commit event and ACK.
        # The test drops the client transport after observing this prompt.
        return sio.not_handled
    await sio.emit("prompt_committed", meta, to=sid)
    return {"accepted": True, "prompt_committed": True, **meta}


@sio.on("resume_stream")
async def resume_stream(sid, data):
    events.append({"event": "resume", "chat": data["chat_id"]})
    if not await allow_ack(data["chat_id"], "resume"):
        return sio.not_handled
    snapshot = streams[data["chat_id"]]
    snapshot["seq"] += 1
    snapshot["assistant_content"] = f"Recovered progress {snapshot['seq']}"
    snapshot["assistant_parts"] = [{"type": "text", "content": snapshot["assistant_content"]}]
    return {"status": "snapshot", "snapshot": snapshot}


@api.get("/state")
async def state():
    return events


@api.post("/fault/{chat_id}")
async def fault(chat_id: str, request: Request):
    prior = faults.get(chat_id, {})
    faults[chat_id] = await request.json()
    previous = fault_changed.get(chat_id)
    fault_changed[chat_id] = asyncio.Event()
    if previous:
        previous.set()
    if any(prior.get("hold_" + op) and not faults[chat_id].get("hold_" + op) for op in ("join", "resume")):
        # Wait until released handlers actually send their late ACKs. A later
        # round trip on the same socket proves the client consumed those frames.
        await asyncio.gather(*tuple(pending_acks.get(chat_id, ())))
        for sid in tuple(connected_sids):
            try:
                await sio.call("fixture_barrier", {}, to=sid, timeout=10)
            except socketio.exceptions.TimeoutError:
                # A socket the test dropped while the fault was held can never
                # ack; its teardown retires the sid while this call waits. One
                # that is still connected after the timeout is a real stall.
                if sid in connected_sids:
                    raise
    return {"configured": True}


@sio.on("cancel")
async def cancel(sid, data):
    events.append({"event": "cancel", "chat": data["chat_id"]})


@api.post("/finish/{chat_id}")
async def finish(chat_id: str):
    snapshot = streams[chat_id]
    snapshot["status"] = "done"
    await sio.emit("done", snapshot, room=chat_id)
    return {"finished": True}


async def main():
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))

    class ReadyServer(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets=sockets)
            print(json.dumps({"port": listener.getsockname()[1]}), flush=True)

    server = ReadyServer(
        uvicorn.Config(socketio.ASGIApp(sio, api), log_level="error", lifespan="off")
    )
    await server.serve(sockets=[listener])


asyncio.run(main())
