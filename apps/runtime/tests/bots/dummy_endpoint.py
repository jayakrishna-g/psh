"""Local-only manual fixture: python tests/bots/dummy_endpoint.py --port 60019.

Use /v1/chat/completions in an isolated dev bots.json. No keys or external calls.
"""

from __future__ import annotations

import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class DummyHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.send_response(200 if self.path in {"/health", "/metrics"} else 404)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        with self.server.state_lock:
            data = {
                "ok": True,
                "calls": self.server.calls,
                "context_sizes": self.server.context_sizes,
            }
        self.wfile.write(json.dumps(data).encode())

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 512_000:
                raise ValueError
            body = json.loads(self.rfile.read(length))
            messages = body["messages"]
            prompt = messages[-1]["content"]
            if not isinstance(prompt, str) or messages[-1]["role"] != "user":
                raise ValueError
        except (ValueError, KeyError, TypeError, IndexError):
            self.send_error(400)
            return
        with self.server.state_lock:
            self.server.calls += 1
            self.server.context_sizes.append(len(messages))
            fail = "fail once" in prompt.lower() and prompt not in self.server.failed_prompts
            if fail:
                self.server.failed_prompts.add(prompt)
        if fail:
            self.send_response(503)
            self.end_headers()
            return
        previous = [message["content"] for message in messages[:-1] if message["role"] == "user"]
        text = f"**Dummy bot** received: {prompt}\n\n"
        text += (
            f"I remember your earlier message: {previous[-1]}"
            if previous
            else "This is our first turn. Replies stream directly into Cairnly."
        )
        if "slow" in prompt.lower():
            text += "\n\n" + "A longer streamed reply you can stop at any time. " * 6
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            for index in range(0, len(text), 12):
                frame = {
                    "choices": [
                        {
                            "index": 0,
                            "delta": {"content": text[index : index + 12]},
                            "finish_reason": None,
                        }
                    ]
                }
                self.wfile.write(("data: " + json.dumps(frame) + "\n\n").encode())
                self.wfile.flush()
                time.sleep(0.15)
            self.wfile.write(
                b'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
            )
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=60019)
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), DummyHandler)
    server.state_lock = threading.Lock()
    server.calls = 0
    server.context_sizes = []
    server.failed_prompts = set()
    print(
        f"Dummy completions endpoint listening on http://127.0.0.1:{server.server_port}/v1/chat/completions",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
