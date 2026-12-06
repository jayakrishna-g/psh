"""Cairnly's tools over stdio, for an ACP agent that only speaks stdio MCP.

ACP requires every agent to run stdio MCP servers; HTTP is optional (an agent
advertises it), and some agents ignore HTTP servers. T3 Code hands such
agents its MCP server through a stdio bridge; this is ours. The agent starts
this script as the ``cairnly`` MCP server; it forwards each JSON-RPC line from
stdin to the runtime's per-chat endpoint (``CAIRNLY_ACP_MCP_URL``, with the
grant's bearer token in ``CAIRNLY_ACP_MCP_TOKEN``) and writes each answer back as
one line on stdout.

Stdlib only and run by path (``python -I stdio_relay.py``), so it starts
quickly and imports nothing from the runtime. Requests are relayed
concurrently: a question waiting for the user must not hold up a ping.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import urllib.error
import urllib.request

# A question can wait for the user for a long time; the agent cancels it.
REQUEST_TIMEOUT_SECONDS = 24 * 60 * 60

_write_lock = threading.Lock()


def _emit(message: dict) -> None:
    line = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
    with _write_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def _relay(line: str, url: str, token: str) -> None:
    try:
        message = json.loads(line)
    except ValueError:
        _emit({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
        return
    request = urllib.request.Request(
        url,
        data=line.encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        },
    )
    message_id = message.get("id") if isinstance(message, dict) else None
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            body = response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", errors="replace")
        if message_id is not None and not body.strip().startswith("{"):
            body = json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": message_id,
                    "error": {"code": -32000, "message": f"Cairnly tools: HTTP {error.code}"},
                }
            )
    except OSError as error:
        if message_id is not None:
            _emit(
                {
                    "jsonrpc": "2.0",
                    "id": message_id,
                    "error": {"code": -32000, "message": f"Cairnly tools unreachable: {error}"},
                }
            )
        return
    # A notification is answered with no body; a request with its JSON-RPC reply.
    if message_id is None or not body.strip():
        return
    try:
        reply = json.loads(body)
    except ValueError:
        return
    if isinstance(reply, dict) and reply.get("id") is None:
        reply["id"] = message_id
    _emit(reply)


def main() -> int:
    url = os.environ.get("CAIRNLY_ACP_MCP_URL")
    token = os.environ.get("CAIRNLY_ACP_MCP_TOKEN")
    if not url or not token:
        sys.stderr.write("CAIRNLY_ACP_MCP_URL and CAIRNLY_ACP_MCP_TOKEN are required\n")
        return 2
    for raw in sys.stdin:
        line = raw.strip()
        if line:
            threading.Thread(target=_relay, args=(line, url, token), daemon=True).start()
    return 0


if __name__ == "__main__":
    sys.exit(main())
