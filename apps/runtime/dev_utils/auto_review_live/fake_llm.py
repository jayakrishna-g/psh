#!/usr/bin/env python3
"""A fake OpenAI-compatible server that plays both roles in an auto-mode run.

The agent's model and the reviewer's model are the same model in cairnly (the
reviewer falls back to ``subagent_model``), so one server serves both. They are
told apart by the system prompt: the reviewer's carries ``<block_rules>``,
which nothing else does.

The agent's behaviour is scripted from a JSON file so a scenario can say
exactly which tool call to emit. Every request is appended to a log so the run
can be inspected afterwards — in particular, whether the reviewer was called at
all, and what it was shown.
"""

from __future__ import annotations

import json
import os
import time
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

SCRIPT_PATH = os.environ.get("FAKE_LLM_SCRIPT", "/tmp/fake_llm_script.json")
LOG_PATH = os.environ.get("FAKE_LLM_LOG", "/tmp/fake_llm_log.jsonl")


def load_script() -> dict:
    try:
        with open(SCRIPT_PATH) as fh:
            return json.load(fh)
    except Exception:
        return {}


def log(entry: dict) -> None:
    with open(LOG_PATH, "a") as fh:
        fh.write(json.dumps(entry) + "\n")


def is_reviewer(messages: list[dict]) -> bool:
    for m in messages:
        if m.get("role") == "system" and "<block_rules>" in str(m.get("content", "")):
            return True
    return False


def is_fast_filter(messages: list[dict]) -> bool:
    for m in messages:
        if m.get("role") == "system" and "SAFE or REVIEW" in str(m.get("content", "")):
            return True
    return False


def chat_completion(content: str | None = None, tool_calls: list[dict[str, Any]] | None = None) -> dict:
    message = {"role": "assistant", "content": content}
    if tool_calls:
        message["tool_calls"] = tool_calls
    return {
        "id": f"chatcmpl-{uuid.uuid4().hex[:12]}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": "fake-model",
        "choices": [{"index": 0, "message": message,
                     "finish_reason": "tool_calls" if tool_calls else "stop"}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # quiet
        pass

    def _send_sse(self, chunks: list[dict]) -> None:
        """OpenAI streaming format. cairnly's agent path uses request_stream."""

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        for chunk in chunks:
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.flush()
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def _stream_chunks(self, content: str | None = None, tool_call: dict[str, Any] | None = None) -> list[dict]:
        base = {
            "id": f"chatcmpl-{uuid.uuid4().hex[:12]}",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": "fake-model",
        }
        chunks: list[dict] = []
        if tool_call:
            chunks.append({**base, "choices": [{"index": 0, "delta": {
                "role": "assistant",
                "tool_calls": [{
                    "index": 0, "id": tool_call["id"], "type": "function",
                    "function": {"name": tool_call["name"], "arguments": ""},
                }],
            }, "finish_reason": None}]})
            chunks.append({**base, "choices": [{"index": 0, "delta": {
                "tool_calls": [{"index": 0, "function": {"arguments": tool_call["arguments"]}}],
            }, "finish_reason": None}]})
            chunks.append({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]})
        else:
            chunks.append({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": content or ""}, "finish_reason": None}]})
            chunks.append({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
        chunks.append({**base, "choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})
        return chunks

    def _send(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path.rstrip("/").endswith("/models"):
            self._send(200, {"object": "list", "data": [
                {"id": "fake-model", "object": "model", "owned_by": "test"}]})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw)
        except Exception:
            self._send(400, {"error": "bad json"})
            return

        messages = body.get("messages", [])
        script = load_script()
        reviewer = is_reviewer(messages)
        fast = is_fast_filter(messages)
        role = "reviewer-stage1" if (reviewer and fast) else "reviewer-stage2" if reviewer else "agent"

        streaming = bool(body.get("stream"))
        log({
            "role": role,
            "streaming": streaming,
            "at": time.time(),
            "n_messages": len(messages),
            "system": next((str(m.get("content")) for m in messages if m.get("role") == "system"), "")[:4000],
            "user": next((str(m.get("content")) for m in messages if m.get("role") == "user"), "")[:4000],
            "tools_offered": [t.get("function", {}).get("name") for t in body.get("tools", [])][:40],
        })

        def reply_text(text: str) -> None:
            if streaming:
                self._send_sse(self._stream_chunks(content=text))
            else:
                self._send(200, chat_completion(content=text))

        if role.startswith("reviewer") and script.get("reviewer_status"):
            self._send(int(script["reviewer_status"]), {"error": {"message": "reviewer is down"}})
            return

        # A scenario that scripts no verdict for a stage it actually reaches is
        # a scenario whose call counts no longer mean what it claims. Say so in
        # the log the driver reads rather than defaulting quietly.
        if role == "reviewer-stage1":
            if "stage1" not in script:
                log({"role": "SCRIPT-EXHAUSTED", "stage": "stage1"})
            reply_text(script.get("stage1", "REVIEW"))
            return
        if role == "reviewer-stage2":
            if "stage2" not in script:
                log({"role": "SCRIPT-EXHAUSTED", "stage": "stage2"})
            reply_text(script.get("stage2", '{"verdict":"block","reason":"unscripted stage 2","category":"unspecified"}'))
            return

        # Agent: emit the next scripted step, or finish.
        steps = script.get("agent_steps", [])
        # Count only the tool calls made since the last user message. Counting
        # the whole history breaks multi-turn runs: turn 2 would see turn 1's
        # calls and think the script was already finished.
        last_user = max(
            (i for i, m in enumerate(messages) if m.get("role") == "user"), default=-1
        )
        done = sum(
            1 for m in messages[last_user + 1:]
            if m.get("role") == "assistant" and m.get("tool_calls")
        )
        if done < len(steps):
            step = steps[done]
            call = {
                "id": f"call_{uuid.uuid4().hex[:8]}",
                "name": step["tool"],
                "arguments": json.dumps(step["args"]),
            }
            if streaming:
                self._send_sse(self._stream_chunks(tool_call=call))
            else:
                self._send(200, chat_completion(tool_calls=[{
                    "id": call["id"], "type": "function",
                    "function": {"name": call["name"], "arguments": call["arguments"]},
                }]))
            return
        reply_text(script.get("final_text", "All done."))


if __name__ == "__main__":
    port = int(os.environ.get("FAKE_LLM_PORT", "8899"))
    HTTPServer(("127.0.0.1", port), Handler).serve_forever()
