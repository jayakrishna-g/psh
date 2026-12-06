"""A minimal Cairnly agent SDK app: one prompt, one custom tool, one answer.

The app is deliberately small — it is the *sample* a user copies to start
building with the SDK, and the *gate* CI runs against a freshly built wheel. It
does one real agent turn and asserts that it happened:

* the SDK starts its worker and a stdio MCP child process for ``word_count``,
* the model asks for that tool,
* the tool result travels back through the SDK,
* the model answers, and the answer streams out as ``AssistantMessage``.

Two ways to run it:

Offline, no key, no account — the default, and what CI runs::

    python run_smoke.py --scripted

With the real gateway and a real model::

    export CAIRNLY_API_KEY="cairnly_sk_..."      # or read it from the repo's infra.env
    export CAIRNLY_LLM_ID="<model-id>"
    python run_smoke.py

The exit status is 0 only if the tool actually ran and the final answer came
back; anything else is a failure with a readable reason.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
from pathlib import Path

from smoke_tools import word_count
from cairnly_runtime import (
    AssistantMessage,
    ResultMessage,
    SdkMcpServerConfig,
    create_sdk_mcp_server,
    tool,
    cairnly,
)

PROMPT = "Use the word_count tool to count the words in 'hello cairnly sdk', then say what it returned."
TOOL_ALIAS = "smoke-tools"
TOOL_NAME = "word_count"
# What the scripted gateway's final text says; with a real model only the tool
# round trip is required, since models phrase their answer freely.
SCRIPTED_FINAL_TEXT = "word_count reported 3 words."
UPSTREAM_MODEL = "sdk-smoke-model"


def build_server() -> SdkMcpServerConfig:
    """Wrap ``word_count`` as an SDK MCP server the agent can call."""

    return create_sdk_mcp_server(
        name=TOOL_ALIAS,
        tools=[
            tool(
                TOOL_NAME,
                "Count the words and characters in a piece of text.",
                {
                    "type": "object",
                    "properties": {"text": {"type": "string", "description": "The text to measure."}},
                    "required": ["text"],
                },
            )(word_count),
        ],
    )


def start_scripted_gateway() -> tuple[object, str]:
    """Start the scripted gateway in-process; returns ``(server, base_url)``."""

    from scripted_gateway import serve

    server = serve(tool_name=f"mcp__{TOOL_ALIAS}__{TOOL_NAME}")
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    # A bound socket answers immediately; this only covers a slow first bind.
    for _ in range(100):
        if server.server_address:
            break
        time.sleep(0.01)
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def run_turn(*, model: str, api_key: str, workspace: Path, data_dir: Path) -> dict[str, object]:
    """Run one agent turn and return what it produced."""

    tool_calls: list[str] = []
    text_parts: list[str] = []
    result: ResultMessage | None = None

    with cairnly(
        workspace=workspace,
        cwd=workspace,
        mode="read",
        model=model,
        api_key=api_key,
        data_dir=data_dir,
        title="SDK smoke",
        instructions="Answer using the tools you are given. Do not invent tool output.",
        sdk_mcp_servers=[build_server()],
        hooks={"PreToolUse": lambda payload: tool_calls.append(payload.tool_name or "")},
    ) as agent:
        for message in agent.stream_prompt(PROMPT):
            if isinstance(message, AssistantMessage):
                text_parts.append("".join(block.text for block in message.content))
            elif isinstance(message, ResultMessage):
                result = message

    return {
        "chat_id": result.chat_id if result else None,
        "text": "".join(text_parts),
        "tool_calls": tool_calls,
        "usage": result.usage if result else None,
    }


def check_turn(outcome: dict[str, object], *, expect_text: str | None) -> list[str]:
    """Return the reasons the turn failed the gate; empty means it passed."""

    problems: list[str] = []
    calls = outcome.get("tool_calls") or []
    expected_call = f"mcp__{TOOL_ALIAS}__{TOOL_NAME}"
    if not any(expected_call in call for call in calls):
        problems.append(f"the agent never called {expected_call} (calls: {list(calls)})")
    if not outcome.get("chat_id"):
        problems.append("the turn returned no chat id")
    text = str(outcome.get("text") or "")
    if not text.strip():
        problems.append("the turn produced no assistant text")
    if expect_text is not None and expect_text not in text:
        problems.append(f"the answer did not contain {expect_text!r}; got: {text[:400]!r}")
    return problems


def main(argv: list[str] | None = None) -> int:
    """Run the smoke turn and report the verdict as an exit status."""

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "--scripted",
        action="store_true",
        help="run offline against the bundled scripted gateway (no key, no account)",
    )
    parser.add_argument("--workspace", default=str(Path(__file__).resolve().parent))
    parser.add_argument("--data-dir", default=None, help="runtime state directory (default: a temp dir)")
    args = parser.parse_args(argv)

    workspace = Path(args.workspace).resolve()
    data_dir = Path(args.data_dir).resolve() if args.data_dir else None

    gateway: object | None = None
    if args.scripted:
        gateway, base_url = start_scripted_gateway()
        # The worker reads its routing from the environment, so the scripted
        # gateway is configured the same way the real one is.
        os.environ["RUNTIME_API_GATEWAY_URL"] = base_url
        model = UPSTREAM_MODEL
        api_key = "scripted-gateway-no-key"
        expect_text = SCRIPTED_FINAL_TEXT
        print(f"[smoke] scripted gateway at {base_url}", flush=True)
    else:
        api_key = os.getenv("CAIRNLY_API_KEY") or ""
        model = os.getenv("CAIRNLY_LLM_ID") or ""
        expect_text = None
        if not api_key or not model:
            print(
                "Set CAIRNLY_API_KEY and CAIRNLY_LLM_ID to run against the real gateway "
                "(or pass --scripted to run offline).",
                file=sys.stderr,
            )
            return 2

    try:
        outcome = run_turn(model=model, api_key=api_key, workspace=workspace, data_dir=data_dir)
    except Exception as error:  # noqa: BLE001 - a failure here is the gate's verdict
        print(f"[smoke] FAILED: {type(error).__name__}: {error}", file=sys.stderr)
        return 1
    finally:
        if gateway is not None:
            gateway.shutdown()  # type: ignore[attr-defined]

    problems = check_turn(outcome, expect_text=expect_text)
    print(f"[smoke] chat_id: {outcome['chat_id']}", flush=True)
    print(f"[smoke] tool calls: {json.dumps(outcome['tool_calls'], ensure_ascii=False)}", flush=True)
    print(f"[smoke] usage: {json.dumps(outcome['usage'], ensure_ascii=False)}", flush=True)
    print(f"[smoke] answer: {str(outcome['text']).strip()[:400]}", flush=True)
    if problems:
        for problem in problems:
            print(f"[smoke] FAILED: {problem}", file=sys.stderr)
        return 1
    print("[smoke] PASSED: one real agent turn with a working custom tool", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
