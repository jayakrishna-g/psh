"""Translates pydantic-ai streaming events to Socket.IO wire dicts using UIEventStream.

Pydantic-ai's ``UIEventStream`` dispatches native events to typed handler methods
automatically — no manual dispatch needed. We subclass it and override each handler
to yield our ``ws_protocol``-compatible dicts.

Usage::

    translator = StreamEventTranslator("chat_service")
    stream = agent.run_stream_events(message, deps=context, ...)
    async for wire_event in translator.stream(stream):
        await sio.emit_to_chat(chat_id, wire_event["type"], wire_event)

    final_content, content_parts = translator.build_committed_parts()
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from copy import deepcopy
from dataclasses import asdict, is_dataclass
from typing import Any

import httpx
import httpx2
import structlog
from pydantic_ai import AgentRunResultEvent
from pydantic_ai.messages import (
    BinaryContent,
    FunctionToolResultEvent,
    ImageUrl,
    ModelMessage,
    NativeToolCallPart,
    NativeToolReturnPart,
    TextPart,
    TextPartDelta,
    ThinkingPart,
    ThinkingPartDelta,
    ToolCallPart,
    ToolCallPartDelta,
    ToolReturnPart,
)
from pydantic_ai.ui import UIEventStream

from cairnly_sdk.chat.persistence import (
    PersistedCompletion,
    build_message_content_parts,
    collect_persistence_data,
    merge_text_chunks,
    new_persisted_completion,
)
from cairnly_sdk.client.session import StreamSessionState, apply_event

# A status error raised by the HTTP transport itself, from either library
# (pydantic-ai 2's providers run on httpx2; callers may pass httpx clients).
_STATUS_ERRORS: tuple[type[Exception], ...] = (httpx.HTTPStatusError, httpx2.HTTPStatusError)


logger = structlog.get_logger(__name__)


def _response_json(response: Any) -> Any:
    """The response's JSON body, or None when it is unread or not JSON."""
    try:
        return response.json()
    except Exception:  # noqa: BLE001 - a streamed (unread) or non-JSON body
        return None



def _extract_mcp_app_info(content: Any) -> dict[str, str] | None:
    """Return the ``{resourceUri, serverId}`` dict if this tool result is an MCP-App.

    Detection order (per ext-apps spec + our internal marker for back-compat):

    1. ``content`` is a dict with nested ``__artifact_meta__.mcpApp`` (our server
       stamps this with ``serverAlias`` so the client knows which MCP server to
       proxy tool calls through — canonical path).
    2. ``content`` is a dict with ``_meta.ui.resourceUri`` (ext-apps spec format).
       ``serverId`` is omitted and must be resolved client-side from the tool's
       registered server alias.
    3. ``content`` is a stringified JSON payload of either of the above.
    4. ``content`` is a list that includes an embedded ``UIResource`` content
       part (``type == "resource"``, ``resource.uri`` starts with ``ui://``).

    Returns ``None`` if no MCP-App marker is present.
    """
    if content is None:
        return None

    # Step 1+2: dict payload.
    if isinstance(content, dict):
        return _extract_from_dict(content)

    # Step 4: list of content parts.
    if isinstance(content, list):
        for part in content:
            if not isinstance(part, dict):
                continue
            if part.get("type") == "resource":
                resource = part.get("resource") or {}
                uri = resource.get("uri") or ""
                if isinstance(uri, str) and uri.startswith("ui://"):
                    return {"resourceUri": uri, "serverId": ""}
            hit = _extract_from_dict(part) if isinstance(part, dict) else None
            if hit is not None:
                return hit
        return None

    # Step 3: JSON-looking string.
    if isinstance(content, str):
        raw = content.strip()
        if raw.startswith("{") and raw.endswith("}"):
            try:
                parsed = json.loads(raw)
            except (ValueError, TypeError):
                return None
            if isinstance(parsed, dict):
                return _extract_from_dict(parsed)
        return None

    return None


def _json_safe_tool_output(value: Any) -> Any:
    """Return a compact JSON-safe representation for UI-facing tool output.

    Tool results are still delivered to the model through pydantic-ai's native
    message objects. This helper only protects the runtime's wire/event-log/UI
    payloads, where raw bytes and pydantic dataclasses cannot pass through
    ``json.dumps`` and should not be streamed to the renderer.
    """
    if isinstance(value, BinaryContent):
        summary: dict[str, Any] = {
            "type": "binary_content",
            "media_type": str(value.media_type),
            "size_bytes": len(value.data),
            "identifier": value.identifier,
        }
        try:
            summary["format"] = value.format
        except ValueError:
            pass
        return summary

    if isinstance(value, ImageUrl):
        summary = {
            "type": "image_url",
            "url": value.url,
        }
        if value.media_type:
            summary["media_type"] = value.media_type
        if value.identifier:
            summary["identifier"] = value.identifier
        return summary

    if isinstance(value, bytes | bytearray | memoryview):
        return {
            "type": "binary_data",
            "size_bytes": len(value),
        }

    if isinstance(value, dict):
        return {str(key): _json_safe_tool_output(item) for key, item in value.items()}

    if isinstance(value, list):
        return [_json_safe_tool_output(item) for item in value]

    if isinstance(value, tuple):
        return [_json_safe_tool_output(item) for item in value]

    if isinstance(value, str | int | float | bool) or value is None:
        return value

    if hasattr(value, "model_dump"):
        try:
            return _json_safe_tool_output(value.model_dump(mode="json"))
        except (TypeError, ValueError):
            pass

    if is_dataclass(value):
        try:
            return _json_safe_tool_output(asdict(value))
        except (TypeError, ValueError):
            pass

    try:
        json.dumps(value)
        return value
    except (TypeError, ValueError):
        return str(value)


def _extract_from_dict(payload: dict[str, Any]) -> dict[str, str] | None:
    meta = payload.get("__artifact_meta__")
    if isinstance(meta, dict):
        app = meta.get("mcpApp")
        if isinstance(app, dict):
            uri = app.get("resourceUri")
            alias = app.get("serverAlias") or app.get("serverId") or ""
            if isinstance(uri, str) and uri.startswith("ui://"):
                return {"resourceUri": uri, "serverId": alias or ""}

    top_meta = payload.get("_meta")
    if isinstance(top_meta, dict):
        ui = top_meta.get("ui")
        if isinstance(ui, dict):
            uri = ui.get("resourceUri")
            if isinstance(uri, str) and uri.startswith("ui://"):
                return {"resourceUri": uri, "serverId": ""}
    return None


def _stringify_tool_args(args: Any) -> str:
    if isinstance(args, dict):
        return json.dumps(args)
    return str(args or "")


class StreamEventTranslator(UIEventStream[None, dict[str, Any], Any, Any]):
    """Translates pydantic-ai events to ws_protocol dicts + accumulates persistence data.

    Extends pydantic-ai's ``UIEventStream`` — event dispatch is handled by the
    base class. We only define what each event produces.
    """

    def __init__(self, service_name: str) -> None:
        super().__init__(run_input=None)
        self.persisted: PersistedCompletion = new_persisted_completion(service_name)
        self._live_response = StreamSessionState(chat_id="")
        self.event_order: int = 0
        self.final_text: str = ""
        self.active_tool_calls: dict[str, dict[str, Any]] = {}
        self.tool_phase_announced: bool = False

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    async def restore_completed_messages(self, messages: list[ModelMessage]) -> dict[str, Any]:
        """Seed a fresh translator from the completed prefix of a durable turn.

        Use the same handlers as live streaming for persistence, tool metadata
        and UI ordering. Do not re-emit individual calls: return one replacement
        snapshot so reconnect cannot render previously completed tools twice.
        """
        for message in messages:
            for part in message.parts:
                if isinstance(part, TextPart):
                    events = self.handle_text_start(part)
                elif isinstance(part, ThinkingPart):
                    events = self.handle_thinking_start(part)
                elif isinstance(part, ToolCallPart):
                    events = self.handle_tool_call_start(part)
                elif isinstance(part, ToolReturnPart):
                    events = self.handle_function_tool_result(FunctionToolResultEvent(part))
                else:
                    continue
                async for event in events:
                    apply_event(self._live_response, event['type'], event)
        return {
            'type': 'model_request_reset',
            'content': self._live_response.assistant_content,
            'content_parts': deepcopy(self._live_response.assistant_parts),
        }

    async def translate(self, event: Any) -> list[dict[str, Any]]:
        """Translate a single event. Convenience for per-event processing."""
        results: list[dict[str, Any]] = []
        async for wire_event in self.handle_event(event):
            results.append(wire_event)
        return results

    async def handle_event(self, event: Any) -> AsyncIterator[dict[str, Any]]:
        """Handle SDK-local events alongside native pydantic-ai events."""
        if isinstance(event, dict) and event.get("type") == "_model_request_checkpoint":
            # Snapshot both our persistence accumulator and UIEventStream's
            # part/tool deduplication state. Retried tool IDs must be reusable.
            self._request_checkpoint = deepcopy(
                {key: value for key, value in self.__dict__.items() if key != "_request_checkpoint"}
            )
            return
        if isinstance(event, dict) and event.get("type") == "_model_request_rollback":
            self.__dict__.update(deepcopy(self._request_checkpoint))
            yield {
                "type": "model_request_reset",
                "content": self._live_response.assistant_content,
                "content_parts": deepcopy(self._live_response.assistant_parts),
            }
            return
        if isinstance(event, dict) and event.get("type") in {"usage", "status"}:
            yield event
            return
        async for wire_event in super().handle_event(event):
            yield wire_event

    async def stream(self, native_stream: AsyncIterator[Any]) -> AsyncIterator[dict[str, Any]]:
        """Async streaming — pipe ``run_stream_events()`` through translation.

        Usage::

            async for wire_event in translator.stream(agent.run_stream_events(...)):
                await sio.emit(wire_event["type"], wire_event)
        """
        async for wire_event in self.transform_stream(native_stream):
            apply_event(self._live_response, wire_event["type"], wire_event)
            yield wire_event

    async def on_error(self, error: Exception) -> AsyncIterator[dict[str, Any]]:
        """Surface stream exceptions as a wire ``error`` event.

        pydantic-ai's ``transform_stream`` catches exceptions raised by the
        agent stream (gateway 4xx/5xx, network failures, model errors) and
        routes them here. The base implementation is a no-op, which causes
        the stream to end silently with no ``done`` and no ``error`` — the
        UI just hangs. Yield an explicit error wire event instead.

        This is the ONLY point where the exception object still exists — after
        here only the wire dict survives. anyio task groups (agent graph, MCP
        transports, httpx) wrap the real failure in (nested)
        ``BaseExceptionGroup`` whose ``str()`` is just "unhandled errors in a
        TaskGroup", so unwrap to the leaf: the wire ``error`` text, the
        ``error_type``, and any ``status_code``/``error_body`` all come from
        the leaf, and the full chain is logged here with traceback (nothing
        downstream can).

        For ``ModelHTTPError``, the structured ``status_code`` and ``error_body``
        fields let the runtime detect context-window-exceeded errors without
        fragile text matching.
        """
        from pydantic_ai.exceptions import ModelHTTPError

        from cairnly_sdk.core.errors import find_exception, primary_leaf

        http_error = find_exception(error, ModelHTTPError)
        leaf = http_error or primary_leaf(error)
        leaf_text = str(leaf) or leaf.__class__.__name__
        if leaf is not error:
            # Keep the leaf class name visible — "ClosedResourceError: " beats
            # "unhandled errors in a TaskGroup (1 sub-exception)".
            leaf_text = f"{leaf.__class__.__name__}: {str(leaf)}".rstrip(": ")
        event: dict[str, Any] = {
            "type": "error",
            "error": leaf_text,
            "error_type": leaf.__class__.__name__,
        }
        status_error = find_exception(error, _STATUS_ERRORS)
        if http_error is not None:
            event["status_code"] = http_error.status_code
            event["error_body"] = http_error.body
        elif status_error is not None:
            # An HTTP transport that raises the upstream status itself (the
            # local runtime's LLM retrier, once its retries run out) reaches
            # here unwrapped from openai>=3, which wraps only network errors.
            event["status_code"] = status_error.response.status_code
            event["error_body"] = _response_json(status_error.response)
        # Plain-text traceback, size-capped. Deliberately NOT exc_info=: the
        # structlog dev renderer pretty-prints exc_info with frame locals
        # (which include full prompts) and can burn tens of seconds per error.
        import traceback as _traceback

        tb_text = "".join(
            _traceback.format_exception(type(error), error, error.__traceback__)
        )
        logger.error(
            "Agent stream raised",
            error=leaf_text,
            error_type=leaf.__class__.__name__,
            traceback=tb_text[-6000:],
        )
        yield event

    def build_committed_parts(self) -> tuple[str, list[dict[str, Any]]]:
        """After streaming, return ``(final_content, content_parts)`` for persistence."""
        content_parts = build_message_content_parts(
            tool_calls=list(self.persisted.tool_calls),
            reasoning=list(self.persisted.reasoning),
            text_chunks=list(self.persisted.text_chunks),
        )
        final_content = (
            merge_text_chunks(self.persisted.text_chunks)
            or self.persisted.content
            or self.final_text
        )
        return final_content, content_parts

    # ------------------------------------------------------------------
    # Required UIEventStream method
    # ------------------------------------------------------------------

    def encode_event(self, event: dict[str, Any]) -> str:
        """Serialize wire event to JSON string (required by UIEventStream)."""
        return json.dumps(event)

    # ------------------------------------------------------------------
    # Text handlers
    # ------------------------------------------------------------------

    async def handle_text_start(self, part: TextPart, follows_text: bool = False) -> AsyncIterator[dict[str, Any]]:
        if part.content:
            self._record_text(part.content)
            yield {"type": "text_delta", "text": part.content}

    async def handle_text_delta(self, delta: TextPartDelta) -> AsyncIterator[dict[str, Any]]:
        if delta.content_delta:
            self._record_text(delta.content_delta)
            yield {"type": "text_delta", "text": delta.content_delta}

    # ------------------------------------------------------------------
    # Reasoning/thinking handlers
    # ------------------------------------------------------------------

    async def handle_thinking_start(self, part: ThinkingPart, follows_thinking: bool = False) -> AsyncIterator[dict[str, Any]]:
        if part.content:
            self._record_reasoning(part.content)
            yield {"type": "reasoning_delta", "text": part.content}

    async def handle_thinking_delta(self, delta: ThinkingPartDelta) -> AsyncIterator[dict[str, Any]]:
        if delta.content_delta:
            self._record_reasoning(delta.content_delta)
            yield {"type": "reasoning_delta", "text": delta.content_delta}

    # ------------------------------------------------------------------
    # Tool call handlers
    # ------------------------------------------------------------------

    async def handle_tool_call_start(self, part: ToolCallPart) -> AsyncIterator[dict[str, Any]]:
        self.event_order += 1
        args_str = _stringify_tool_args(part.args)
        self.active_tool_calls.setdefault(
            part.tool_call_id,
            {"call_id": part.tool_call_id, "name": part.tool_name, "arguments": args_str, "announced": False},
        )
        collect_persistence_data(
            self.persisted,
            {"event_type": "tool_call_start", "data": {"tool_call_id": part.tool_call_id, "tool_name": part.tool_name}},
            self.event_order,
        )
        if args_str:
            collect_persistence_data(
                self.persisted,
                {"event_type": "tool_call_delta", "data": {"tool_call_id": part.tool_call_id, "args_delta": args_str}},
                self.event_order,
            )
        if not self.tool_phase_announced:
            self.tool_phase_announced = True
            yield {"type": "status", "status": "running_local_tools", "message": "Executing tools."}
        state = self.active_tool_calls[part.tool_call_id]
        if not state["announced"]:
            state["announced"] = True
            yield {"type": "tool_call", "call_id": part.tool_call_id, "name": part.tool_name, "arguments": args_str}

    async def handle_tool_call_delta(self, delta: ToolCallPartDelta) -> AsyncIterator[dict[str, Any]]:
        self.event_order += 1
        tool_call_id = delta.tool_call_id or ""
        state = self.active_tool_calls.setdefault(
            tool_call_id, {"call_id": tool_call_id, "name": None, "arguments": "", "announced": False},
        )
        args = delta.args_delta
        if isinstance(args, dict):
            args = json.dumps(args)
        args_str = str(args or "")
        state["arguments"] = f"{state['arguments']}{args_str}"
        collect_persistence_data(
            self.persisted,
            {"event_type": "tool_call_delta", "data": {"tool_call_id": tool_call_id, "args_delta": args_str}},
            self.event_order,
        )
        if args_str:
            yield {"type": "tool_call_args_delta", "call_id": tool_call_id, "name": state.get("name"), "arguments": args_str}

    async def handle_function_tool_result(self, event: FunctionToolResultEvent) -> AsyncIterator[dict[str, Any]]:
        self.event_order += 1
        r = event.part
        tool_call_id = getattr(r, "tool_call_id", "")
        tool_name = getattr(r, "tool_name", "")
        content = getattr(r, "content", None)
        # Extract MCP-App discovery info before flattening ``content`` to a
        # string — once it's ``str(content)`` we lose nested-dict access.
        mcp_app = _extract_mcp_app_info(content)
        metadata = getattr(r, "metadata", None)
        shell_id = metadata.get("shell_id") if isinstance(metadata, dict) else None
        if not isinstance(shell_id, str) or not shell_id:
            shell_id = None
        content = _json_safe_tool_output(content)
        state = self.active_tool_calls.setdefault(
            tool_call_id, {"call_id": tool_call_id, "name": tool_name, "arguments": "", "announced": False},
        )
        if tool_name:
            state["name"] = tool_name
        collect_persistence_data(
            self.persisted,
            {"event_type": "tool_result", "data": {"tool_call_id": tool_call_id, "tool_name": state.get("name"), "result": content, "mcp_app": mcp_app, "shell_id": shell_id}},
            self.event_order,
        )
        wire: dict[str, Any] = {"type": "tool_result", "call_id": tool_call_id, "name": state.get("name"), "output": content}
        if mcp_app is not None:
            wire["mcp_app"] = mcp_app
        if shell_id is not None:
            wire["shell_id"] = shell_id
        yield wire

    # ------------------------------------------------------------------
    # Builtin tool handlers (inner-agent tools via PassthroughChatModel)
    # ------------------------------------------------------------------

    async def handle_builtin_tool_call_start(self, part: NativeToolCallPart) -> AsyncIterator[dict[str, Any]]:
        self.event_order += 1
        tool_call_id = str(getattr(part, "tool_call_id", "") or getattr(part, "id", ""))
        tool_name = str(getattr(part, "tool_name", ""))
        args_str = _stringify_tool_args(getattr(part, "args", ""))
        self.active_tool_calls[tool_call_id] = {
            "call_id": tool_call_id, "name": tool_name, "arguments": args_str, "announced": True,
        }
        collect_persistence_data(
            self.persisted,
            {"event_type": "tool_call_start", "data": {"tool_call_id": tool_call_id, "tool_name": tool_name}},
            self.event_order,
        )
        if args_str:
            collect_persistence_data(
                self.persisted,
                {"event_type": "tool_call_delta", "data": {"tool_call_id": tool_call_id, "args_delta": args_str}},
                self.event_order,
            )
        if not self.tool_phase_announced:
            self.tool_phase_announced = True
            yield {"type": "status", "status": "running_local_tools", "message": "Executing tools in the agent."}
        yield {"type": "tool_call", "call_id": tool_call_id, "name": tool_name, "arguments": args_str}

    async def handle_builtin_tool_return(self, part: NativeToolReturnPart) -> AsyncIterator[dict[str, Any]]:
        self.event_order += 1
        tool_call_id = str(getattr(part, "tool_call_id", ""))
        tool_name = str(getattr(part, "tool_name", ""))
        content = _json_safe_tool_output(getattr(part, "content", None))
        state = self.active_tool_calls.get(tool_call_id)
        if state and tool_name:
            state["name"] = tool_name
        collect_persistence_data(
            self.persisted,
            {"event_type": "tool_result", "data": {"tool_call_id": tool_call_id, "tool_name": tool_name or (state.get("name") if state else ""), "result": content}},
            self.event_order,
        )
        yield {"type": "tool_result", "call_id": tool_call_id, "name": tool_name or (state.get("name") if state else "tool"), "output": content}

    # ------------------------------------------------------------------
    # Final result
    # ------------------------------------------------------------------

    async def handle_run_result(self, event: AgentRunResultEvent) -> AsyncIterator[dict[str, Any]]:
        result = event.result
        output = result.output
        if isinstance(output, str):
            self.final_text = output or self.final_text
            self.persisted.content = self.final_text
        usage = result.usage
        if usage:
            self.persisted.usage = {
                "input_tokens": usage.input_tokens or 0,
                "output_tokens": usage.output_tokens or 0,
                "total_tokens": usage.total_tokens or 0,
            }
            yield {"type": "usage", **self.persisted.usage}

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _record_text(self, content: str) -> None:
        self.event_order += 1
        self.final_text += content
        collect_persistence_data(
            self.persisted,
            {"event_type": "text_delta", "data": {"content": content}},
            self.event_order,
        )

    def _record_reasoning(self, content: str) -> None:
        self.event_order += 1
        collect_persistence_data(
            self.persisted,
            {"event_type": "reasoning_delta", "data": {"content": content}},
            self.event_order,
        )
