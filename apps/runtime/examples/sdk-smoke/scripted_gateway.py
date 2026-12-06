"""A tiny scripted stand-in for the Cairnly gateway, used by the CI SDK gate.

Why this exists: the release step has to prove that the *built wheel* can run a
real agent turn — worker process, model request, tool-call round trip, streamed
answer — before anything is published. That must not need a live model key, a
reachable gateway or an account, or the gate becomes flaky and the release
depends on someone else's uptime.

So this server speaks just enough of the gateway's OpenAI-compatible surface:

* ``GET  /llm/v1/models``      — a one-model catalog, so the runtime resolves a
  gateway model without the real marketplace.
* ``POST /llm/v1/chat/completions`` — the scripted turn.

The script is deliberate, and it is the actual assertion of the gate:

1. The first completion, with no tool result in the request yet, asks for one
   tool call: the app's ``word_count``.
2. The next completion is only answered if the request carries a tool result
   whose content really came back from that tool — the substring this server
   requires is ``'words': 3``, computed by ``word_count("hello cairnly sdk")`` in a
   separate MCP child process. If the tool never ran, or its result never made
   it back through the SDK, this server fails the request instead of answering.

So a passing run proves the round trip happened; it cannot pass on a stub.

Run it directly to see it work::

    python scripted_gateway.py --port 0     # prints the port it bound, then serves
"""

from __future__ import annotations

import argparse
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

# The word count ``word_count("hello cairnly sdk")`` must have produced. Required in
# the tool result before the scripted model will answer. Matched with a regex so
# the same check holds whether the SDK passes the tool result as Python repr
# (``'words': 3``) or JSON (``"words": 3``).
EXPECTED_TOOL_RESULT = re.compile(r"""["']words["']\s*:\s*3\b""")
# What the scripted model answers once it has seen that tool result.
FINAL_TEXT = "word_count reported 3 words."
MODEL_ID = "sdk-smoke-model"


def _catalog() -> dict[str, Any]:
    """A one-model gateway catalog payload."""

    return {
        "object": "list",
        "data": [
            {
                "id": MODEL_ID,
                "object": "model",
                "created": 0,
                "owned_by": "sdk-smoke",
                "provider_id": "cairnly_gateway",
                "execution_route": "llm_proxy",
                "display_name": "SDK smoke model",
                "context_length": 128_000,
                "supports_reasoning": False,
                "supports_image_input": False,
                "supports_document_input": False,
                "supports_multiple_system_messages": True,
            }
        ],
    }


def _tool_results(payload: dict[str, Any]) -> list[str]:
    """Stringified ``role=tool`` message contents in one completion request."""

    contents: list[str] = []
    for message in payload.get("messages") or []:
        if isinstance(message, dict) and message.get("role") == "tool":
            content = message.get("content")
            contents.append(content if isinstance(content, str) else json.dumps(content))
    return contents


def scripted_reply(payload: dict[str, Any], tool_name: str) -> dict[str, Any]:
    """Decide the model response for one request.

    Returns a dict of ``{"tool_call": {...}}`` or ``{"text": ...}``; raises
    :class:`ScriptMismatch` when the request is not what the script expects.
    """

    results = _tool_results(payload)
    if not results:
        return {
            "tool_call": {
                "name": tool_name,
                "arguments": json.dumps({"text": "hello cairnly sdk"}),
            }
        }
    joined = "\n".join(results)
    if not EXPECTED_TOOL_RESULT.search(joined):
        raise ScriptMismatch(
            f"the model was asked to answer, but the tool result it received does not contain "
            f"{EXPECTED_TOOL_RESULT.pattern!r}; got: {joined[:400]}"
        )
    return {"text": FINAL_TEXT}


class ScriptMismatch(RuntimeError):
    """The SDK did not perform the turn the script expects."""


def _sse(chunk: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(chunk)}\n\n".encode()


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    # Set on the server instance by ``serve``; the tool name the script calls.
    tool_name: str = "word_count"
    completions: int = 0

    def log_message(self, _format: str, *args: object) -> None:
        """Silence per-request logging: CI output stays readable."""

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        """Serve the model catalog; everything else is a 404."""

        if self.path.split("?")[0] == "/llm/v1/models":
            self._send_json(200, _catalog())
            return
        self._send_json(404, {"error": {"message": f"not scripted: GET {self.path}"}})

    def do_POST(self) -> None:
        """Serve one scripted chat completion, streamed as SSE like the gateway."""

        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw or b"{}")
        except ValueError:
            self._send_json(400, {"error": {"message": "request body was not JSON"}})
            return
        if self.path.split("?")[0] != "/llm/v1/chat/completions":
            self._send_json(404, {"error": {"message": f"not scripted: POST {self.path}"}})
            return

        type(self).completions += 1
        try:
            reply = scripted_reply(payload, type(self).tool_name)
        except ScriptMismatch as error:
            # A 400 with the reason: the SDK surfaces it in the failure, so CI
            # says why the gate failed instead of just "model call failed".
            self._send_json(400, {"error": {"message": str(error), "type": "script_mismatch"}})
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        base = {"id": "chatcmpl-smoke", "object": "chat.completion.chunk", "created": 0, "model": MODEL_ID}
        if "tool_call" in reply:
            call = reply["tool_call"]
            delta = {
                "role": "assistant",
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "call_smoke_1",
                        "type": "function",
                        "function": {"name": call["name"], "arguments": call["arguments"]},
                    }
                ],
            }
            finish = "tool_calls"
        else:
            delta = {"role": "assistant", "content": reply["text"]}
            finish = "stop"

        for chunk in (
            {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        ):
            data = _sse(chunk)
            self.wfile.write(hex(len(data))[2:].encode() + b"\r\n" + data + b"\r\n")
            self.wfile.flush()
        done = b"data: [DONE]\n\n"
        self.wfile.write(hex(len(done))[2:].encode() + b"\r\n" + done + b"\r\n")
        self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()


def serve(*, host: str = "127.0.0.1", port: int = 0, tool_name: str = "word_count") -> ThreadingHTTPServer:
    """Start the scripted gateway; the caller reads ``server_address[1]``."""

    handler = type("ScriptedGatewayHandler", (_Handler,), {"tool_name": tool_name})
    server = ThreadingHTTPServer((host, port), handler)
    return server


def main() -> None:
    """Run the scripted gateway until interrupted, printing the bound port."""

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--tool", default="word_count", help="tool name the script calls")
    args = parser.parse_args()

    server = serve(host=args.host, port=args.port, tool_name=args.tool)
    print(f"scripted gateway listening on http://{args.host}:{server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
