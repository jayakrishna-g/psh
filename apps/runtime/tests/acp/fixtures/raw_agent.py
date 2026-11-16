"""A stdlib-only peer for transport failures that conforming SDKs cannot emit."""

import argparse
import json
import sys
import time

parser = argparse.ArgumentParser()
parser.add_argument("--stop-reading", action="store_true")
parser.add_argument("--invalid-update", action="store_true")
parser.add_argument("--duplicate-session", action="store_true")
args = parser.parse_args()


def send(payload):
    print(json.dumps({"jsonrpc": "2.0", **payload}), flush=True)


next_session = 0
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "initialize":
        send(
            {
                "id": message["id"],
                "result": {
                    "protocolVersion": 1,
                    "agentCapabilities": {"loadSession": False},
                    "agentInfo": {"name": "independent-peer", "version": "1.0"},
                },
            }
        )
    elif method == "session/new":
        next_session += 1
        session_id = "duplicate" if args.duplicate_session else str(next_session)
        send({"id": message["id"], "result": {"sessionId": session_id}})
        if args.stop_reading:
            time.sleep(60)
    elif method == "session/prompt":
        params = message["params"]
        content = {} if args.invalid_update else "independent peer"
        send(
            {
                "method": "session/update",
                "params": {
                    "sessionId": params["sessionId"],
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": content},
                    },
                },
            }
        )
        send({"id": message["id"], "result": {"stopReason": "end_turn"}})
