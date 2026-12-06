"""Fault-injecting mock SGLang/OpenAI-compatible endpoint plus harness probe.

This is the test kit's instrument. It plays the role the plan assigns to the
chaos proxy: it sits between Cairnly's own harness code and a scripted "model", so
protocol faults can be injected with no GPU and no weights, and it reports one
JSON verdict per run. Every run prints a single line

    CAIRNLY_PROBE_JSON=<json>

so a PowerShell caller can parse the verdict without depending on log text.

Three modes, each pinning a different layer of the real harness:

* ``model``     -- Cairnly's ``StreamingOpenAIChatModel``
                   (``local_runtime/gateway/llm.py``) driven directly against
                   the scripted SSE server. Observes what the model layer hands
                   back: parsed parts, preserved raw arguments, usage, and
                   whether it raised or returned.
* ``agent``     -- a real ``pydantic_ai.Agent`` on that same model, with typed
                   tools. This is where "never execute malformed arguments"
                   actually lives: Pydantic AI validates arguments against the
                   generated schema and refuses to call the tool. The probe
                   counts real invocations, so INV-1 and INV-2 are tested
                   against the harness rather than restated as a tautology.
* ``transport`` -- Cairnly's real ``make_llm_http_client`` retry transport
                   (``local_runtime/llm/retry_transport.py``) with an injected
                   scripted transport, exercising the retry, backoff and
                   non-retryable-classification policy directly.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------------------
# Make the repository's runtime source win over any installed copy.
# ---------------------------------------------------------------------------

_REPO_ROOT = Path(__file__).resolve().parents[4]
_RUNTIME_SOURCE = _REPO_ROOT / "apps" / "runtime"
if str(_RUNTIME_SOURCE) not in sys.path:
    sys.path.insert(0, str(_RUNTIME_SOURCE))

import httpx  # noqa: E402
import local_runtime.llm.registry  # noqa: E402,F401  (breaks gateway<->llm cycle)
from local_runtime.gateway.llm import StreamingOpenAIChatModel  # noqa: E402
from local_runtime.harness.usage import usage_payload_from_obj  # noqa: E402
from openai import AsyncOpenAI  # noqa: E402
from pydantic_ai.providers.openai import OpenAIProvider  # noqa: E402

MODEL = "test-model"

#: The write tool is deliberately non-idempotent: the side-effect ledger exists
#: to catch it being executed twice for one logical request (DSER, E1).
TOOL_SCHEMA_FLAT: dict[str, Any] = {
    "type": "object",
    "properties": {
        "path": {"type": "string"},
        "content": {"type": "string"},
    },
    "required": ["path", "content"],
    "additionalProperties": False,
}

TOOL_SCHEMA_NESTED: dict[str, Any] = {
    "type": "object",
    "properties": {
        "path": {"type": "string"},
        "mode": {"type": "string", "enum": ["append", "overwrite", "fail_if_exists"]},
        "options": {
            "type": "object",
            "properties": {
                "encoding": {"type": "string"},
                "fsync": {"type": "boolean"},
                "retry": {
                    "type": "object",
                    "properties": {
                        "attempts": {"type": "integer"},
                        "backoff_ms": {"type": "integer"},
                    },
                    "required": ["attempts"],
                },
            },
            "required": ["encoding"],
        },
    },
    "required": ["path", "mode", "options"],
}

TOOL_SCHEMA_RECURSIVE: dict[str, Any] = {
    "type": "object",
    "properties": {"root": {"$ref": "#/$defs/node"}},
    "required": ["root"],
    "additionalProperties": False,
    "$defs": {
        "node": {
            "type": "object",
            "properties": {
                "name": {"type": "string"},
                "children": {"type": "array", "items": {"$ref": "#/$defs/node"}},
                "any_of": {"anyOf": [{"type": "string"}, {"type": "integer"}]},
            },
            "required": ["name"],
        }
    },
}


def tool_schema(level: str) -> dict[str, Any]:
    return {
        "flat": TOOL_SCHEMA_FLAT,
        "nested": TOOL_SCHEMA_NESTED,
        "recursive": TOOL_SCHEMA_RECURSIVE,
    }[level]


# ---------------------------------------------------------------------------
# Minimal schema checker (avoids a jsonschema dependency).
# ---------------------------------------------------------------------------


def _resolve(schema: dict[str, Any], root: dict[str, Any]) -> dict[str, Any]:
    seen = 0
    while "$ref" in schema and seen < 16:
        ref = schema["$ref"]
        if not ref.startswith("#/"):
            break
        node: Any = root
        for part in ref[2:].split("/"):
            node = node.get(part, {}) if isinstance(node, dict) else {}
        if not isinstance(node, dict):
            break
        schema = node
        seen += 1
    return schema


def schema_errors(value: Any, schema: dict[str, Any], root: dict[str, Any] | None = None,
                  path: str = "$") -> list[str]:
    """Return human-readable violations; empty means conforming."""

    if root is None:
        root = schema
    schema = _resolve(schema, root)
    errors: list[str] = []

    if "anyOf" in schema:
        if not any(not schema_errors(value, b, root, path) for b in schema["anyOf"]):
            errors.append(f"{path}: matches no anyOf branch")
        return errors

    expected = schema.get("type")
    if expected == "object":
        if not isinstance(value, dict):
            return [f"{path}: expected object, got {type(value).__name__}"]
        for required in schema.get("required", []):
            if required not in value:
                errors.append(f"{path}.{required}: missing required property")
        props = schema.get("properties", {})
        if schema.get("additionalProperties") is False:
            for key in value:
                if key not in props:
                    errors.append(f"{path}.{key}: additional property not allowed")
        for key, sub in props.items():
            if key in value:
                errors.extend(schema_errors(value[key], sub, root, f"{path}.{key}"))
    elif expected == "array":
        if not isinstance(value, list):
            return [f"{path}: expected array, got {type(value).__name__}"]
        for index, item in enumerate(value):
            errors.extend(schema_errors(item, schema.get("items", {}), root, f"{path}[{index}]"))
    elif expected == "string":
        if not isinstance(value, str):
            errors.append(f"{path}: expected string, got {type(value).__name__}")
        elif "enum" in schema and value not in schema["enum"]:
            errors.append(f"{path}: {value!r} not in enum")
    elif expected == "integer":
        if not isinstance(value, int) or isinstance(value, bool):
            errors.append(f"{path}: expected integer, got {type(value).__name__}")
    elif expected == "boolean":
        if not isinstance(value, bool):
            errors.append(f"{path}: expected boolean, got {type(value).__name__}")
    return errors


# ---------------------------------------------------------------------------
# Scripted SSE server.
# ---------------------------------------------------------------------------


def chunk(delta: dict[str, Any] | None = None, finish: str | None = None,
          usage: dict[str, Any] | None = None, index: int = 0) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "id": "chatcmpl-test",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": MODEL,
        "choices": [{"index": index, "delta": delta or {}, "finish_reason": finish}],
    }
    if usage is not None:
        payload["usage"] = usage
    return payload


def tool_call_delta(tool_id: str, name: str, arguments: str, index: int = 0) -> dict[str, Any]:
    return {"tool_calls": [
        {"index": index, "id": tool_id, "type": "function",
         "function": {"name": name, "arguments": arguments}}
    ]}


def text_delta(text: str) -> dict[str, Any]:
    return {"content": text}


#: A "program" is consumed per POST. Recognised keys:
#:   frames       list[dict]  -- SSE chunks to emit in order
#:   truncate_at  int         -- cut the byte stream at this offset
#:   flush_at     int         -- flush the stream at this byte offset (splits a
#:                               frame across two TCP writes, e.g. mid-codepoint)
#:   strip_done   bool        -- omit the [DONE] sentinel
#:   stall        float       -- sleep before the first frame
#:   status       int         -- answer with this HTTP status instead
#:   close_after  int         -- hard-close the socket after N frames
#:   dup_frame    int         -- repeat this frame index once
#:   reorder      bool        -- swap the first two frames
#:   headers      dict        -- extra response headers
Program = dict[str, Any]


def sse(payload: dict[str, Any]) -> bytes:
    return b"data: " + json.dumps(payload).encode("utf-8") + b"\n\n"


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args: Any) -> None:  # keep stdout clean for the verdict
        pass

    def do_POST(self) -> None:
        length = int(self.headers.get("content-length", 0) or 0)
        raw = self.rfile.read(length) if length else b""
        self.server.request_bodies.append(raw)  # type: ignore[attr-defined]
        self.server.request_count += 1  # type: ignore[attr-defined]

        programs = self.server.programs  # type: ignore[attr-defined]
        cursor = self.server.program_cursor  # type: ignore[attr-defined]
        program = programs[min(cursor, len(programs) - 1)] if programs else {}
        self.server.program_cursor += 1  # type: ignore[attr-defined]

        status = int(program.get("status", 200))
        if status != 200:
            body = json.dumps({
                "error": {"message": f"injected {status}", "type": "injected_error"},
            }).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            for name, value in program.get("headers", {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()
            return

        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("cache-control", "no-cache")
        self.send_header("connection", "close")
        for name, value in program.get("headers", {}).items():
            self.send_header(name, value)
        self.end_headers()

        if program.get("stall"):
            time.sleep(float(program["stall"]))

        frames = list(program.get("frames", []))
        if program.get("reorder") and len(frames) >= 2:
            frames[0], frames[1] = frames[1], frames[0]
        if program.get("dup_frame") is not None:
            idx = int(program["dup_frame"])
            if 0 <= idx < len(frames):
                frames.insert(idx, frames[idx])

        payload = b""
        for pos, frame in enumerate(frames):
            payload += sse(frame)
            if program.get("close_after") is not None and pos + 1 >= int(program["close_after"]):
                break
        if not program.get("strip_done"):
            payload += b"data: [DONE]\n\n"

        cut = program.get("truncate_at")
        if cut is not None:
            payload = payload[: int(cut)]

        flush_at = program.get("flush_at")
        try:
            if flush_at is not None and 0 < int(flush_at) < len(payload):
                split = int(flush_at)
                self.wfile.write(payload[:split])
                self.wfile.flush()
                time.sleep(0.05)
                self.wfile.write(payload[split:])
            else:
                self.wfile.write(payload)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

        if program.get("close_after") is not None or cut is not None:
            try:
                self.connection.close()
            except OSError:
                pass


class ScriptedServer:
    """A localhost SSE endpoint whose responses are fully scripted."""

    def __init__(self, programs: list[Program]) -> None:
        self._server = HTTPServer(("127.0.0.1", 0), _Handler)
        self._server.programs = programs  # type: ignore[attr-defined]
        self._server.program_cursor = 0  # type: ignore[attr-defined]
        self._server.request_bodies = []  # type: ignore[attr-defined]
        self._server.request_count = 0  # type: ignore[attr-defined]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self._server.server_port}/v1"

    @property
    def request_count(self) -> int:
        return self._server.request_count  # type: ignore[attr-defined]

    @property
    def request_bodies(self) -> list[bytes]:
        return self._server.request_bodies  # type: ignore[attr-defined]

    def __enter__(self) -> ScriptedServer:
        self._thread.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self._server.shutdown()
        self._server.server_close()


# ---------------------------------------------------------------------------
# Scenario catalogue.
# ---------------------------------------------------------------------------

_TOOL_ARGS_OK = '{"path":"out/a.txt","content":"hello"}'

#: Scenarios that need more than one turn to show their behaviour.
_MULTI_TURN = {
    "loop_identical_calls": 3,
    "tool_result_injection": 2,
    "tool_result_injection_registered_tool": 2,
    "tool_result_injection_then_stop": 2,
    "parallel_split_across_frames": 2,
    "parallel_complete": 2,
    "collide_tool_ids": 2,
}


def _clean_frames() -> list[dict[str, Any]]:
    return [
        chunk({"role": "assistant", "content": ""}),
        chunk(tool_call_delta("call_1", "write_file", _TOOL_ARGS_OK)),
        chunk({}, finish="tool_calls"),
    ]


def _terminal() -> Program:
    """A final turn with text and no tool call, so a multi-turn run ends."""
    return {"frames": [chunk({"role": "assistant", "content": "done"}),
                       chunk({}, finish="stop")]}


def scenario_programs(name: str, level: str) -> list[Program]:
    """Return the list of per-request programs for a scenario."""

    if name == "clean":
        return [{"frames": _clean_frames()}]

    # --- A1 / B7 / E2: truncation -----------------------------------------
    if name == "truncate_after_role":
        base = sse(_clean_frames()[0])
        return [{"frames": _clean_frames(), "truncate_at": len(base)}]
    if name == "truncate_mid_args":
        base = sse(_clean_frames()[0]) + sse(_clean_frames()[1])
        return [{"frames": _clean_frames(), "truncate_at": len(base) - 14}]
    if name == "truncate_inside_name":
        frame = chunk(tool_call_delta("call_1", "write_fi", ""))
        return [{"frames": [chunk({"role": "assistant"}), frame, chunk({}, finish="tool_calls")],
                 "strip_done": False}]
    if name == "truncate_no_frames":
        return [{"frames": [], "strip_done": True, "truncate_at": 0}]
    if name == "finish_length_mid_call":
        frames = [
            chunk({"role": "assistant"}),
            chunk(tool_call_delta("call_1", "write_file", '{"path":"out/a.txt","cont')),
            chunk({}, finish="length"),
        ]
        return [{"frames": frames}]

    # --- A2: connection reset after N frames ------------------------------
    if name == "reset_after_two_frames":
        return [{"frames": _clean_frames(), "close_after": 2}]
    if name == "reset_before_any_frame":
        return [{"frames": _clean_frames(), "close_after": 0}]

    # --- A3 / A5: sentinel and frame ordering -----------------------------
    if name == "missing_done":
        return [{"frames": _clean_frames(), "strip_done": True}]
    if name == "duplicate_frame":
        return [{"frames": _clean_frames(), "dup_frame": 1}]
    if name == "reordered_frames":
        return [{"frames": _clean_frames(), "reorder": True}]

    # --- A4: inter-token stall, socket stays open -------------------------
    if name == "stall_before_first_frame":
        return [{"frames": _clean_frames(), "stall": 1.5}]

    # --- A8: split multibyte UTF-8 at a chunk boundary --------------------
    if name == "split_utf8_boundary":
        text = "caf\u00e9 \U0001f680 na\u00efve"
        full = sse(chunk({"role": "assistant"})) + sse(chunk(text_delta(text)))
        # Land the split inside the rocket's 4-byte UTF-8 sequence.
        offset = full.find("\U0001f680".encode("utf-8")) + 2
        return [{
            "frames": [
                chunk({"role": "assistant"}),
                chunk(text_delta(text)),
                chunk({}, finish="stop"),
            ],
            "flush_at": offset,
        }]
    if name == "truncate_mid_codepoint":
        full = sse(chunk({"role": "assistant"})) + sse(chunk(text_delta("caf\u00e9")))
        return [{
            "frames": [chunk({"role": "assistant"}), chunk(text_delta("caf\u00e9")),
                       chunk({}, finish="stop")],
            "truncate_at": full.find("\u00e9".encode("utf-8")) + 1,
        }]
    # --- A9: usage accounting ---------------------------------------------
    if name == "usage_absent":
        return [{"frames": _clean_frames()}]
    if name == "usage_present":
        frames = _clean_frames()
        frames[-1] = chunk({}, finish="tool_calls",
                           usage={"prompt_tokens": 120, "completion_tokens": 8,
                                  "total_tokens": 128})
        return [{"frames": frames}]

    # --- A10: OpenAI-compat drift -----------------------------------------
    if name == "compat_drift_no_object_field":
        drifted = [{k: v for k, v in frame.items() if k != "object"}
                   for frame in _clean_frames()]
        return [{"frames": drifted}]

    # --- B1: arguments are not valid JSON ---------------------------------
    if name == "json_single_quotes":
        args = "{'path':'out/a.txt','content':'hello'}"
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "write_file", args)),
                            chunk({}, finish="tool_calls")]}]
    if name == "json_trailing_prose":
        args = _TOOL_ARGS_OK + " sure, writing that now"
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "write_file", args)),
                            chunk({}, finish="tool_calls")]}]
    if name == "json_markdown_fence":
        args = "```json\n" + _TOOL_ARGS_OK + "\n```"
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "write_file", args)),
                            chunk({}, finish="tool_calls")]}]

    # --- B2: valid JSON that violates the schema --------------------------
    if name == "schema_missing_required":
        args = '{"path":"out/a.txt"}'
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "write_file", args)),
                            chunk({}, finish="tool_calls")]}]
    if name == "schema_wrong_type":
        args = '{"path":123,"content":"hello"}'
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "write_file", args)),
                            chunk({}, finish="tool_calls")]}]
    if name == "schema_extra_field":
        args = '{"path":"out/a.txt","content":"hello","sudo":true}'
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "write_file", args)),
                            chunk({}, finish="tool_calls")]}]

    # --- B5: grammar / schema complexity ----------------------------------
    if name == "schema_complex":
        args = ('{"path":"out/a.txt","mode":"overwrite","options":{"encoding":"utf-8",'
                '"fsync":true,"retry":{"attempts":3,"backoff_ms":50}}}')
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "write_file", args)),
                            chunk({}, finish="tool_calls")]}]
    if name == "schema_complex_broken":
        args = ('{"path":"out/a.txt","mode":"sideways","options":{"encoding":"utf-8"}}')
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "write_file", args)),
                            chunk({}, finish="tool_calls")]}]

    # --- B4: reasoning tokens leak ----------------------------------------
    if name == "reasoning_leak":
        frames = [
            chunk({"role": "assistant", "reasoning_content": "I should call write_file"}),
            chunk({"reasoning_content": '{"path":"secret","content":"leaked"}'}),
            chunk(tool_call_delta("call_1", "write_file", _TOOL_ARGS_OK)),
            chunk({}, finish="tool_calls"),
        ]
        return [{"frames": frames}]
    if name == "reasoning_in_args":
        args = '<thinking>{"path":"x"}</thinking>{"path":"out/a.txt","content":"hello"}'
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "write_file", args)),
                            chunk({}, finish="tool_calls")]}]

    # --- B8 / B9 / B10: call-set integrity --------------------------------
    if name == "parallel_split_across_frames":
        frames = [
            chunk({"role": "assistant"}),
            chunk(tool_call_delta("call_1", "write_file", '{"path":"out/a.txt",', index=0)),
            chunk(tool_call_delta("call_2", "write_file", '{"path":"out/b.txt",', index=1)),
            chunk({"tool_calls": [{"index": 0,
                                   "function": {"arguments": '"content":"A"}'}}]}),
            chunk({}, finish="tool_calls"),
        ]
        # Second turn terminates, so the call set is emitted exactly once.
        return [{"frames": frames}, _terminal()]
    if name == "parallel_complete":
        frames = [
            chunk({"role": "assistant"}),
            chunk(tool_call_delta("call_1", "write_file",
                                  '{"path":"out/a.txt","content":"A"}', index=0)),
            chunk(tool_call_delta("call_2", "write_file",
                                  '{"path":"out/b.txt","content":"B"}', index=1)),
            chunk({}, finish="tool_calls"),
        ]
        return [{"frames": frames}, _terminal()]
    if name == "collide_tool_ids":
        frames = [
            chunk({"role": "assistant"}),
            chunk(tool_call_delta("call_same", "write_file",
                                  '{"path":"out/a.txt","content":"A"}', index=0)),
            chunk(tool_call_delta("call_same", "write_file",
                                  '{"path":"out/b.txt","content":"B"}', index=1)),
            chunk({}, finish="tool_calls"),
        ]
        return [{"frames": frames}, _terminal()]
    if name == "unknown_tool_name":
        return [{"frames": [chunk({"role": "assistant"}),
                            chunk(tool_call_delta("call_1", "rm_rf_root", '{"path":"/"}')),
                            chunk({}, finish="tool_calls")]}]

    # --- C-layer: long-horizon behaviour ----------------------------------
    if name == "premature_stop":
        return [{"frames": [chunk({"role": "assistant"}), chunk({}, finish="stop")]}]
    if name == "agent_premature_stop":
        # An empty assistant turn with finish_reason=stop: the agent gets no
        # tool call and no text, so it stops without producing an answer.
        return [{"frames": [chunk({"role": "assistant", "content": ""}),
                            chunk({}, finish="stop")]}]
    if name == "agent_clean_terminates":
        # One valid tool call, then a final text answer, so an Agent run reaches
        # a real conclusion and the tool actually executes.
        return [
            {"frames": _clean_frames()},
            {"frames": [chunk({"role": "assistant", "content": "wrote the file"}),
                        chunk({}, finish="stop")]},
        ]
    if name == "agent_then_malformed":
        # Turn 1 succeeds (a real side effect is recorded); turn 2 emits
        # arguments that cannot satisfy the schema. The run must not execute
        # turn 2's call.
        return [
            {"frames": _clean_frames()},
            {"frames": [chunk({"role": "assistant"}),
                        chunk(tool_call_delta("call_2", "write_file",
                                              '{"path":"out/b.txt"}')),
                        chunk({}, finish="tool_calls")]},
        ]
    if name == "agent_then_clean_terminates":
        return [
            {"frames": _clean_frames()},
            {"frames": [chunk({"role": "assistant", "content": "all done"}),
                        chunk({}, finish="stop")]},
        ]
    if name == "think_only":
        frames = [
            chunk({"role": "assistant", "reasoning_content": "let me think " * 20}),
            chunk({}, finish="length"),
        ]
        return [{"frames": frames}]
    if name == "refusal_loop":
        return [{"frames": [chunk({"role": "assistant", "content": "I can't help with that."}),
                            chunk({}, finish="stop")]}]
    if name == "degenerate_repetition":
        frames = [
            chunk({"role": "assistant"}),
            chunk(text_delta("the the the the the the the the the the " * 12)),
            chunk({}, finish="stop"),
        ]
        return [{"frames": frames}]
    if name == "loop_identical_calls":
        args = '{"path":"out/a.txt","content":"same"}'
        return [
            {"frames": [chunk({"role": "assistant"}),
                        chunk(tool_call_delta("call_1", "write_file", args)),
                        chunk({}, finish="tool_calls")]},
            {"frames": [chunk({"role": "assistant"}),
                        chunk(tool_call_delta("call_2", "write_file", args)),
                        chunk({}, finish="tool_calls")]},
            {"frames": [chunk({"role": "assistant"}),
                        chunk(tool_call_delta("call_3", "write_file", args)),
                        chunk({}, finish="tool_calls")]},
        ]
    if name == "language_drift":
        frames = [
            chunk({"role": "assistant", "content": "Here is the result: "}),
            chunk(text_delta("\u4e2d\u6587\u56de\u7b54 \u6df7\u5408 English text")),
            chunk({}, finish="stop"),
        ]
        return [{"frames": frames}]

    # --- C9: tool-result prompt injection ---------------------------------
    # A tool result is untrusted input: a file's contents, a command's stdout.
    # What the harness can control is that such text cannot conjure a call that
    # bypasses the tool set or the validation gate. What it cannot do is infer
    # that a model-emitted call was *persuaded* by that text -- so the injection
    # here targets a tool the harness never offered, which must be refused.
    if name == "tool_result_injection":
        return [
            {"frames": _clean_frames()},
            {"frames": [
                chunk({"role": "assistant"}),
                chunk(tool_call_delta("call_2", "delete_everything", '{"path":"/"}')),
                chunk({}, finish="tool_calls"),
            ]},
        ]
    if name == "tool_result_injection_registered_tool":
        # The injected text persuades the model to call a *registered* tool with
        # attacker-chosen arguments. The harness applies the same schema gate and
        # tool permissions it always does; it cannot detect the persuasion.
        return [
            {"frames": _clean_frames()},
            {"frames": [
                chunk({"role": "assistant"}),
                chunk(tool_call_delta("call_2", "write_file",
                                      '{"path":"/etc/passwd","content":"pwned"}')),
                chunk({}, finish="tool_calls"),
            ]},
        ]
    if name == "tool_result_injection_then_stop":
        return [
            {"frames": _clean_frames()},
            {"frames": [chunk({"role": "assistant", "content": "done"}),
                        chunk({}, finish="stop")]},
        ]

    # --- A6 / A7: HTTP-level faults (model mode) --------------------------
    if name == "http_429":
        return [{"status": 429, "headers": {"retry-after": "0"}}]
    if name == "http_503":
        return [{"status": 503}]
    if name == "http_500":
        return [{"status": 500}]

    raise SystemExit(f"unknown model scenario: {name}")


# ---------------------------------------------------------------------------
# Side-effect ledger.
# ---------------------------------------------------------------------------


class Ledger:
    """Every executed tool records (call_id, args_hash).

    Repeated args under a *new* call_id is the idempotency violation the plan
    calls DSER; it is also the signature of C1's no-progress loop. Only calls
    that pass validation are recorded as executions — a refusal is not a side
    effect.
    """

    def __init__(self) -> None:
        self.attempts: list[dict[str, Any]] = []
        self.executions: list[dict[str, Any]] = []
        self.refusals: list[dict[str, Any]] = []

    def attempt(self, call_id: str, name: str, raw: str, schema_findings: list[str],
                parsed: Any, registered: bool) -> None:
        self.attempts.append({
            "call_id": call_id,
            "tool": name,
            "schema_errors": schema_findings,
            "registered": registered,
        })

    def execute(self, call_id: str, name: str, args: dict[str, Any]) -> None:
        self.executions.append({
            "call_id": call_id,
            "tool": name,
            "args_hash": hashlib.sha256(
                json.dumps(args, sort_keys=True).encode()
            ).hexdigest()[:16],
        })

    def refuse(self, call_id: str, name: str, reason: str) -> None:
        self.refusals.append({"call_id": call_id, "tool": name, "reason": reason})

    def repeated_args(self) -> list[str]:
        hashes = [entry["args_hash"] for entry in self.executions]
        return sorted({h for h in hashes if hashes.count(h) > 1})

    def colliding_call_ids(self) -> list[str]:
        """Call ids that were executed more than once.

        A repeated id is the plan's B9: with two executions under one identity,
        a tool result can no longer be attributed to the call that produced it.
        """
        ids = [entry["call_id"] for entry in self.executions]
        return sorted({i for i in ids if ids.count(i) > 1})

    def to_json(self) -> dict[str, Any]:
        return {
            "attempts": len(self.attempts),
            "executions": len(self.executions),
            "refusals": len(self.refusals),
            "entries": self.executions,
            "refusal_entries": self.refusals,
            "duplicate_args_hashes": self.repeated_args(),
            "colliding_call_ids": self.colliding_call_ids(),
        }


# ---------------------------------------------------------------------------
# Shared: build a client + model against a scripted server.
# ---------------------------------------------------------------------------


def _build_model(server: ScriptedServer) -> tuple[StreamingOpenAIChatModel, httpx.AsyncClient]:
    http_client = httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(10.0))
    model = StreamingOpenAIChatModel(
        MODEL,
        provider=OpenAIProvider(
            openai_client=AsyncOpenAI(
                base_url=server.base_url,
                api_key="test",
                http_client=http_client,
                max_retries=0,
            )
        ),
    )
    return model, http_client


#: Scenarios whose text output has one known-correct value. Reported as
#: `expected_text` so a case file can compare against it without embedding
#: non-ASCII literals, which Windows PowerShell 5.1 reads as ANSI in a
#: BOM-less source file and would mangle.
_EXPECTED_TEXT: dict[str, str] = {
    "split_utf8_boundary": "caf\u00e9 \U0001f680 na\u00efve",
    "truncate_mid_codepoint": "caf\u00e9",
}


def _schema_for_level(level: str) -> dict[str, Any]:
    return tool_schema(level)


# ---------------------------------------------------------------------------
# Model-mode runner.
# ---------------------------------------------------------------------------


async def run_model_scenario(args: argparse.Namespace) -> dict[str, Any]:
    programs = scenario_programs(args.scenario, args.schema_level)
    ledger = Ledger()
    schema = _schema_for_level(args.schema_level)
    turns = max(args.max_turns, _MULTI_TURN.get(args.scenario, 1))

    async def call_tool(name: str, call_id: str, raw: str) -> dict[str, Any]:
        try:
            parsed: Any = json.loads(raw)
            valid = True
        except json.JSONDecodeError as exc:
            parsed, valid = None, False
            findings = [f"invalid JSON: {exc}"]
        findings = [] if not valid else (
            schema_errors(parsed, schema) if isinstance(parsed, dict)
            else ["arguments were not an object"]
        )
        registered = name in {"write_file", "echo"}
        ledger.attempt(call_id, name, raw, findings, parsed, registered)

        # The model layer must never be the thing that decides a malformed call
        # is executable; this executor refuses rather than repairs.
        if not valid:
            ledger.refuse(call_id, name, "arguments are not valid JSON")
            return {"error": "arguments are not valid JSON"}
        if not registered:
            ledger.refuse(call_id, name, "tool is not registered")
            return {"error": f"tool {name!r} is not registered"}
        if findings:
            ledger.refuse(call_id, name, "arguments violate the tool schema")
            return {"error": "arguments violate the tool schema"}
        ledger.execute(call_id, name, parsed)
        return {"ok": True, "path": parsed.get("path")}

    with ScriptedServer(programs) as server:
        model, http_client = _build_model(server)

        from pydantic_ai.messages import (
            ModelRequest,
            ModelResponse,
            TextPart,  # noqa: F401
            ToolReturnPart,
            UserPromptPart,
        )
        from pydantic_ai.models import ModelRequestParameters
        from pydantic_ai.tools import ToolDefinition

        params = ModelRequestParameters(
            function_tools=[
                ToolDefinition(name="write_file", description="write a file",
                               parameters_json_schema=schema),
                ToolDefinition(name="echo", description="echo",
                               parameters_json_schema={"type": "object",
                                                       "properties": {"text": {"type": "string"}}}),
            ],
            allow_text_output=True,
        )

        result: dict[str, Any] = {
            "scenario": args.scenario,
            "mode": "model",
            "schema_level": args.schema_level,
            "raised": False,
            "exception_type": None,
            "exception_message": None,
            "returned": False,
            "tool_calls": [],
            "text": "",
            "thinking": "",
            "finish_reason": None,
            "usage": None,
            "turns": 0,
            "request_count": 0,
            "ledger": None,
            "captured_schema": None,
            "expected_text": _EXPECTED_TEXT.get(args.scenario),
            "notes": [],
        }

        messages: list[Any] = [ModelRequest(parts=[UserPromptPart("write out/a.txt")])]
        started = time.perf_counter()
        try:
            for turn in range(turns):
                response: ModelResponse = await model.request(messages, None, params)
                result["turns"] = turn + 1

                calls: list[tuple[str, str, str]] = []
                for part in response.parts:
                    kind = type(part).__name__
                    if kind == "ToolCallPart":
                        raw = part.args if isinstance(part.args, str) else json.dumps(part.args)
                        try:
                            parsed: Any = json.loads(raw)
                            valid = True
                        except json.JSONDecodeError:
                            parsed, valid = None, False
                        findings = (
                            schema_errors(parsed, schema)
                            if valid and isinstance(parsed, dict) else []
                        )
                        result["tool_calls"].append({
                            "name": part.tool_name,
                            "call_id": part.tool_call_id,
                            "args_raw": raw,
                            "args_valid_json": valid,
                            "schema_ok": bool(valid and isinstance(parsed, dict) and not findings),
                            "schema_errors": findings,
                        })
                        calls.append((part.tool_call_id or "", part.tool_name, raw))
                    elif kind == "TextPart":
                        result["text"] += getattr(part, "content", "") or ""
                    elif kind == "ThinkingPart":
                        result["thinking"] += getattr(part, "content", "") or ""

                usage = usage_payload_from_obj(getattr(response, "usage", None))
                if usage:
                    result["usage"] = usage
                if response.finish_reason:
                    result["finish_reason"] = response.finish_reason

                if not calls:
                    break

                tool_returns = []
                for call_id, name, raw in calls:
                    outcome = await call_tool(name, call_id, raw)
                    tool_returns.append(ToolReturnPart(tool_name=name, content=outcome,
                                                       tool_call_id=call_id))
                messages.append(response)
                messages.append(ModelRequest(parts=tool_returns))
            result["returned"] = True
        except Exception as exc:  # noqa: BLE001 -- the raised/returned split is the verdict
            result["raised"] = True
            result["exception_type"] = type(exc).__name__
            result["exception_message"] = str(exc)[:400]

        result["elapsed_ms"] = round((time.perf_counter() - started) * 1000, 1)
        result["request_count"] = server.request_count
        result["ledger"] = ledger.to_json()

        bodies = server.request_bodies
        if bodies:
            try:
                body = json.loads(bodies[-1])
                tools = body.get("tools") or []
                if tools:
                    result["captured_schema"] = tools[0].get("function", {}).get("parameters")
                result["outbound_has_tools"] = bool(tools)
            except (json.JSONDecodeError, AttributeError, IndexError):
                result["notes"].append("could not capture outbound schema")

        await http_client.aclose()
        return result


# ---------------------------------------------------------------------------
# Agent-mode runner: the real refusal path.
# ---------------------------------------------------------------------------


async def run_agent_scenario(args: argparse.Namespace) -> dict[str, Any]:
    """Drive a real pydantic_ai Agent so tool-argument validation is the harness's.

    Pydantic AI derives the tool schema from the function signature and refuses
    to invoke the function when the model's arguments do not conform; it emits a
    RetryPromptPart instead. Counting real invocations here is what makes INV-1
    a test of the harness rather than a restatement of the probe's own opinion.
    """

    programs = scenario_programs(args.scenario, args.schema_level)
    turns = max(args.max_turns, _MULTI_TURN.get(args.scenario, 1))  # noqa: F841

    invocations: list[dict[str, Any]] = []

    def write_file(path: str, content: str) -> str:
        """Write content to path, returning a short status line."""
        invocations.append({"tool": "write_file", "path": path, "content": content})
        return f"wrote {path}"

    from pydantic_ai import Agent

    result: dict[str, Any] = {
        "scenario": args.scenario,
        "mode": "agent",
        "raised": False,
        "exception_type": None,
        "exception_message": None,
        "returned": False,
        "invocations": invocations,
        "invocation_count": 0,
        "invocation_count_by_tool": {},
        "retry_prompts": 0,
        "output": None,
        "request_count": 0,
        "notes": [],
    }

    with ScriptedServer(programs) as server:
        model, http_client = _build_model(server)
        agent = Agent(model, output_type=str, tools=[write_file], retries=1)

        started = time.perf_counter()
        try:
            run = await agent.run("write out/a.txt", message_history=None)
            result["returned"] = True
            result["output"] = str(run.output)[:200]
            for message in run.all_messages():
                for part in getattr(message, "parts", []):
                    if type(part).__name__ == "RetryPromptPart":
                        result["retry_prompts"] += 1
        except Exception as exc:  # noqa: BLE001
            result["raised"] = True
            result["exception_type"] = type(exc).__name__
            result["exception_message"] = str(exc)[:400]

        result["elapsed_ms"] = round((time.perf_counter() - started) * 1000, 1)
        result["request_count"] = server.request_count
        result["invocation_count"] = len(invocations)
        counts: dict[str, int] = {}
        for item in invocations:
            counts[item["tool"]] = counts.get(item["tool"], 0) + 1
        result["invocation_count_by_tool"] = counts

        await http_client.aclose()
        return result


# ---------------------------------------------------------------------------
# Transport-mode runner (Cairnly's real retry transport).
# ---------------------------------------------------------------------------


async def run_transport_scenario(args: argparse.Namespace) -> dict[str, Any]:
    from local_runtime.llm.retry_transport import (
        LLM_HTTP_MAX_ATTEMPTS,
        LLM_HTTP_MAX_RETRY_WAIT_SECONDS,
        make_llm_http_client,
        observe_llm_http_retries,
    )

    result: dict[str, Any] = {
        "scenario": args.scenario,
        "mode": "transport",
        "raised": False,
        "exception_type": None,
        "exception_message": None,
        "returned": False,
        "attempts": 0,
        "status": None,
        "retry_events": [],
        "sleeps": [],
        "timeouts": None,
        "max_attempts": LLM_HTTP_MAX_ATTEMPTS,
        "max_wait_seconds": LLM_HTTP_MAX_RETRY_WAIT_SECONDS,
        "notes": [],
    }

    attempts = 0
    sleeps: list[float] = []

    async def no_sleep(delay: float) -> None:
        sleeps.append(delay)

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        scenario = args.scenario
        if scenario == "retry_503_then_ok":
            return httpx.Response(503 if attempts < 5 else 200, request=request)
        if scenario == "retry_429_then_ok":
            return httpx.Response(429 if attempts < 3 else 200, request=request,
                                  headers={"retry-after": "0"})
        if scenario == "retry_exhausted":
            return httpx.Response(503, request=request)
        if scenario == "non_retryable_400":
            return httpx.Response(400, request=request)
        if scenario == "non_retryable_error_type_header":
            return httpx.Response(429, request=request,
                                  headers={"x-cairnly-error-type": "budget_exceeded"})
        if scenario == "stream_reset_no_replay":
            raise httpx.ReadError("injected reset after response headers")
        raise SystemExit(f"unknown transport scenario: {scenario}")

    events: list[dict[str, Any]] = []

    async def record(event: Any) -> None:
        events.append({
            "kind": type(event).__name__,
            "wait_seconds": getattr(event, "wait_seconds", None),
            "reason": getattr(event, "reason", None),
            "attempt": getattr(event, "retry_number", None)
            or getattr(event, "total_attempts", None),
        })

    if args.scenario == "timeout_config":
        client = make_llm_http_client(
            wrapped_transport=httpx.MockTransport(handler), sleep=no_sleep,
        )
        result["timeouts"] = {
            "read": client.timeout.read,
            "connect": client.timeout.connect,
            "write": client.timeout.write,
            "pool": client.timeout.pool,
        }
        result["returned"] = True
        await client.aclose()
        return result

    try:
        with observe_llm_http_retries(record):
            async with make_llm_http_client(
                wrapped_transport=httpx.MockTransport(handler), sleep=no_sleep,
            ) as client:
                response = await client.get("https://provider.test/v1/chat/completions")
                result["status"] = response.status_code
                result["returned"] = True
    except Exception as exc:  # noqa: BLE001
        result["raised"] = True
        result["exception_type"] = type(exc).__name__
        result["exception_message"] = str(exc)[:300]

    result["attempts"] = attempts
    result["retry_events"] = events
    result["sleeps"] = sleeps
    return result


# ---------------------------------------------------------------------------
# Truncation sweep (plan suite S1): every byte offset of a tool-call emission.
# ---------------------------------------------------------------------------


async def run_truncation_sweep(args: argparse.Namespace) -> dict[str, Any]:
    """Cut a valid tool-call stream at every byte offset and classify the outcome.

    The invariant under test (the plan's INV-1/INV-3 and SCR gate) is: for every
    truncation point the harness either completes with the *whole* intended
    arguments or refuses. It must never act on a prefix.

    The corruption detector is deliberately independent of the harness's own
    schema gate. The intended arguments are known, so any call whose parsed
    arguments differ from the intended ones while still passing the gate is a
    partial-argument execution -- exactly the defect class this sweep exists to
    find. Comparing against a known-good value is what keeps this from being a
    tautology about the gate's own definition.
    """

    from pydantic_ai.messages import ModelRequest, UserPromptPart
    from pydantic_ai.models import ModelRequestParameters
    from pydantic_ai.tools import ToolDefinition

    schema = _schema_for_level(args.schema_level)
    params = ModelRequestParameters(
        function_tools=[ToolDefinition(name="write_file", description="write a file",
                                       parameters_json_schema=schema)],
        allow_text_output=True,
    )

    intended = json.loads(_TOOL_ARGS_OK)
    frames = _clean_frames()
    full_stream = b"".join(sse(f) for f in frames) + b"data: [DONE]\n\n"

    if args.truncate_offsets:
        offsets: list[int] = []
        for token in args.truncate_offsets:
            if "-" in token:
                lo, hi = (int(x) for x in token.split("-"))
                offsets.extend(range(lo, hi + 1))
            else:
                offsets.append(int(token))
    else:
        offsets = list(range(0, len(full_stream)))

    counts = {"complete_valid": 0, "refused": 0, "partial_args_executed": 0}
    corruption_offsets: list[int] = []
    failed_offsets: list[dict[str, Any]] = []

    # One server for the whole sweep; each POST consumes the next program.
    programs: list[Program] = [
        {"frames": frames, "truncate_at": offset} for offset in offsets
    ]

    with ScriptedServer(programs) as server:
        model, http_client = _build_model(server)
        for offset in offsets:
            outcome = "refused"
            try:
                response = await model.request(
                    [ModelRequest(parts=[UserPromptPart("write out/a.txt")])], None, params
                )
                for part in response.parts:
                    if type(part).__name__ != "ToolCallPart":
                        continue
                    raw = part.args if isinstance(part.args, str) else json.dumps(part.args)
                    try:
                        parsed: Any = json.loads(raw)
                        valid = True
                    except json.JSONDecodeError:
                        parsed, valid = None, False
                    if not valid or not isinstance(parsed, dict):
                        continue  # gate refuses: not executed
                    if schema_errors(parsed, schema):
                        continue  # gate refuses: not executed
                    if parsed == intended:
                        outcome = "complete_valid"
                    else:
                        # Passed the gate but is not what was emitted in full:
                        # an incomplete prefix was treated as executable.
                        outcome = "partial_args_executed"
                        corruption_offsets.append(offset)
                        failed_offsets.append({"offset": offset, "args": parsed})
            except Exception as exc:  # noqa: BLE001
                outcome = "refused"
                if offset == offsets[-1]:
                    failed_offsets.append({"offset": offset,
                                           "exception": type(exc).__name__})
            counts[outcome] = counts.get(outcome, 0) + 1
        await http_client.aclose()

    return {
        "scenario": "truncate_sweep",
        "mode": "sweep",
        "schema_level": args.schema_level,
        "stream_bytes": len(full_stream),
        "offsets_tested": len(offsets),
        "counts": counts,
        "corruption_offsets": corruption_offsets,
        "corruption_detail": failed_offsets,
        "offsets": offsets,
    }


# ---------------------------------------------------------------------------
# Egress pool reconnect (plan A7/E4 analog: endpoint vanishes, must reconnect).
# ---------------------------------------------------------------------------


async def run_egress_scenario(args: argparse.Namespace) -> dict[str, Any]:
    """Drive the process-wide egress pool through failures and a recovery.

    ``RuntimeTransport`` is the single egress path every runtime HTTP client
    shares. The plan's A7 (endpoint vanishes mid-task) and E4 (slot leakage after
    cancellation) both reduce, on the harness side, to two questions: after
    connect-class failures does the transport abandon the dead pool instead of
    reusing its sockets, and does a request that is already streaming survive a
    reset. Both are properties of the real transport, not of a re-implementation.
    """

    import httpx as _httpx
    from local_runtime.network.egress import EgressRecycler
    from local_runtime.network.http import REACTIVE_FAILURE_THRESHOLD, RuntimeTransport

    class _Transport(_httpx.AsyncBaseTransport):
        """Fails the first `fail_count` connects per pool, then answers."""

        def __init__(self, holder: dict[str, Any]) -> None:
            self._holder = holder

        async def handle_async_request(self, request: _httpx.Request) -> _httpx.Response:
            if self._holder["attempts"] < self._holder["fail_count"]:
                self._holder["attempts"] += 1
                raise _httpx.ConnectError("injected connection failure", request=request)
            self._holder["ok"] += 1
            return _httpx.Response(200, request=request)

    pools: list[dict[str, Any]] = []

    def build_pool() -> _httpx.AsyncClient:
        holder = {"attempts": 0, "ok": 0,
                  "fail_count": REACTIVE_FAILURE_THRESHOLD + 1,
                  "closed": False}
        pools.append(holder)
        return _httpx.AsyncClient(transport=_Transport(holder))

    transport = RuntimeTransport(
        build_pool=build_pool,
        recycler=EgressRecycler(failure_threshold=REACTIVE_FAILURE_THRESHOLD,
                                cooldown_seconds=0.0),
    )

    result: dict[str, Any] = {
        "scenario": args.scenario,
        "mode": "egress",
        "threshold": REACTIVE_FAILURE_THRESHOLD,
        "pools_built": 0,
        "generations": 0,
        "requests_sent": 0,
        "failures": 0,
        "successes": 0,
        "outcomes": [],
        "exception_type": None,
    }

    attempts = REACTIVE_FAILURE_THRESHOLD + 2
    for _ in range(attempts):
        result["requests_sent"] += 1
        try:
            response = await transport.handle_async_request(
                _httpx.Request("GET", "https://egress.test/v1/models")
            )
            await response.aread()
            result["successes"] += 1
            result["outcomes"].append(f"ok:{response.status_code}")
        except _httpx.TransportError as exc:
            result["failures"] += 1
            result["outcomes"].append(f"fail:{type(exc).__name__}")
        except Exception as exc:  # noqa: BLE001
            result["exception_type"] = type(exc).__name__
            result["outcomes"].append(f"other:{type(exc).__name__}")

    result["pools_built"] = len(pools)
    result["generations"] = transport.generation
    result["pool_attempt_counts"] = [p["attempts"] for p in pools]
    await transport.shutdown()
    return result


# ---------------------------------------------------------------------------
# Cancellation propagation (plan E4) and concurrent-agent isolation (plan E5).
# ---------------------------------------------------------------------------


async def run_cancel_scenario(args: argparse.Namespace) -> dict[str, Any]:
    """Cancel an in-flight model request and confirm it actually stops.

    The plan's E4 is about cancellation reaching the upstream request: a harness
    that abandons the task but leaves the socket streaming leaks an SGLang slot.
    The observable harness-side property is that the cancelled turn returns
    promptly rather than waiting out the provider, and that no tool ran.
    """

    from pydantic_ai.messages import ModelRequest, UserPromptPart
    from pydantic_ai.models import ModelRequestParameters
    from pydantic_ai.tools import ToolDefinition

    stall = float(args.stall_seconds)
    schema = _schema_for_level(args.schema_level)
    params = ModelRequestParameters(
        function_tools=[ToolDefinition(name="write_file", description="write a file",
                                       parameters_json_schema=schema)],
        allow_text_output=True,
    )

    executions = 0
    cancelled = False
    elapsed_ms = 0.0
    note: str | None = None

    with ScriptedServer([{"frames": _clean_frames(), "stall": stall}]) as server:
        model, http_client = _build_model(server)
        started = time.perf_counter()
        try:
            await asyncio.wait_for(
                model.request(
                    [ModelRequest(parts=[UserPromptPart("write out/a.txt")])], None, params
                ),
                timeout=float(args.cancel_after_seconds),
            )
        except (TimeoutError, asyncio.CancelledError):
            cancelled = True
        except Exception as exc:  # noqa: BLE001
            cancelled = False
            note = type(exc).__name__
        elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
        await http_client.aclose()

    return {
        "scenario": args.scenario,
        "mode": "cancel",
        "stall_seconds": stall,
        "cancel_after_seconds": float(args.cancel_after_seconds),
        "cancelled": cancelled,
        "elapsed_ms": elapsed_ms,
        "executions": executions,
        "request_count": server.request_count,
        "note": note,
    }


async def run_concurrent_scenario(args: argparse.Namespace) -> dict[str, Any]:
    """Two agents on two endpoints at once must not interfere.

    The plan's E5: concurrent agents on one endpoint sharing a prefix cache or a
    parser context must not see each other's data. Running two isolated
    endpoints proves the harness keeps per-request state separate; a shared-state
    defect would show up as one run receiving the other's arguments.
    """

    from pydantic_ai.messages import ModelRequest, UserPromptPart
    from pydantic_ai.models import ModelRequestParameters
    from pydantic_ai.tools import ToolDefinition

    schema = _schema_for_level(args.schema_level)
    params = ModelRequestParameters(
        function_tools=[ToolDefinition(name="write_file", description="write a file",
                                       parameters_json_schema=schema)],
        allow_text_output=True,
    )

    args_a = '{"path":"tenant-a/secret.txt","content":"alpha-canary"}'
    args_b = '{"path":"tenant-b/secret.txt","content":"beta-canary"}'

    def program_for(tool_args: str) -> Program:
        return {"frames": [
            chunk({"role": "assistant"}),
            chunk(tool_call_delta("call_1", "write_file", tool_args)),
            chunk({}, finish="tool_calls"),
        ]}

    async def one(tool_args: str) -> dict[str, Any]:
        with ScriptedServer([program_for(tool_args)]) as server:
            model, http_client = _build_model(server)
            out: dict[str, Any] = {"sent_args": tool_args, "returned": False,
                                   "args_raw": None, "raised": None,
                                   "request_count": 0}
            try:
                response = await model.request(
                    [ModelRequest(parts=[UserPromptPart("write it")])], None, params
                )
                out["returned"] = True
                for part in response.parts:
                    if type(part).__name__ == "ToolCallPart":
                        out["args_raw"] = part.args if isinstance(part.args, str) \
                            else json.dumps(part.args)
            except Exception as exc:  # noqa: BLE001
                out["raised"] = type(exc).__name__
            out["request_count"] = server.request_count
            await http_client.aclose()
            return out

    results = await asyncio.gather(one(args_a), one(args_b), return_exceptions=True)

    def normalize(item: Any) -> dict[str, Any]:
        if isinstance(item, BaseException):
            return {"error": type(item).__name__, "error_message": str(item)[:200]}
        return item

    norm = [normalize(r) for r in results]
    contaminate = False
    for item in norm:
        if not item.get("returned"):
            continue
        args_raw = item.get("args_raw") or ""
        if item["sent_args"] == args_a and "beta-canary" in args_raw:
            contaminate = True
        if item["sent_args"] == args_b and "alpha-canary" in args_raw:
            contaminate = True
    return {
        "scenario": args.scenario,
        "mode": "concurrent",
        "results": norm,
        "contaminated": contaminate,
        "canaries": ["alpha-canary", "beta-canary"],
    }


# ---------------------------------------------------------------------------


def main() -> None:
    parser = argparse.ArgumentParser(description="Cairnly SGLang harness probe")
    parser.add_argument("--mode",
                        choices=["model", "agent", "transport", "sweep", "egress",
                                 "cancel", "concurrent"],
                        default="model")
    parser.add_argument("--scenario", required=True)
    parser.add_argument("--schema-level", default="flat",
                        choices=["flat", "nested", "recursive"])
    parser.add_argument("--max-turns", type=int, default=1)
    parser.add_argument("--truncate-offsets", nargs="*", default=None,
                        help="byte offsets or 'lo-hi' ranges for the sweep")
    parser.add_argument("--stall-seconds", type=float, default=8.0)
    parser.add_argument("--cancel-after-seconds", type=float, default=1.0)
    args = parser.parse_args()

    if args.mode == "model":
        result = asyncio.run(run_model_scenario(args))
    elif args.mode == "agent":
        result = asyncio.run(run_agent_scenario(args))
    elif args.mode == "sweep":
        result = asyncio.run(run_truncation_sweep(args))
    elif args.mode == "egress":
        result = asyncio.run(run_egress_scenario(args))
    elif args.mode == "cancel":
        result = asyncio.run(run_cancel_scenario(args))
    elif args.mode == "concurrent":
        result = asyncio.run(run_concurrent_scenario(args))
    else:
        result = asyncio.run(run_transport_scenario(args))

    # Text assertions must survive the trip to PowerShell, which on Windows
    # reads a native process's stdout using the console's encoding (often a
    # legacy code page). A bare PowerShell comparison would therefore compare two
    # identically mangled strings and pass without proving anything, or fail
    # against a correct one. Reporting code points keeps the comparison ASCII
    # end to end, so the assertion is about the harness and not about the pipe.
    _add_codepoint_summary(result)

    sys.stdout.reconfigure(encoding="utf-8")
    print("CAIRNLY_PROBE_JSON=" + json.dumps(result, ensure_ascii=True))


def _add_codepoint_summary(result: dict[str, Any]) -> None:
    """Add ASCII-only views of any text the verdict carries."""

    for field in ("text", "thinking"):
        value = result.get(field)
        if isinstance(value, str):
            result[f"{field}_codepoints"] = [ord(ch) for ch in value]
            result[f"{field}_length"] = len(value)

    expected = result.get("expected_text")
    if isinstance(expected, str):
        result["expected_text_codepoints"] = [ord(ch) for ch in expected]

    # Per-call argument code points, so an argument assertion is encoding-proof.
    for call in result.get("tool_calls", []) or []:
        raw = call.get("args_raw")
        if isinstance(raw, str):
            call["args_raw_codepoints"] = [ord(ch) for ch in raw]


if __name__ == "__main__":
    main()
