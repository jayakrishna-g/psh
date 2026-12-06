"""Gateway-backed Pydantic AI model wiring."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING, Any

import httpx2
import structlog
from local_runtime.gateway.request_delta import GatewayDeltaPolicy, GatewayDeltaTransport
from local_runtime.gateway.request_gzip import GatewayGzipPolicy, GatewayGzipTransport
from local_runtime.gateway.stream_timing import GatewayStreamTimingTransport
from local_runtime.harness.capabilities.subagent.events import (
    _current_subagent_task_id,
    emit_subagent,
)
from local_runtime.llm.retry_transport import RetrySleep, make_llm_http_client
from openai.types.chat.chat_completion_message_function_tool_call_param import (
    ChatCompletionMessageFunctionToolCallParam,
)
from pydantic_ai.exceptions import ModelHTTPError
from pydantic_ai.messages import (
    ModelMessage,
    ModelResponse,
    PartDeltaEvent,
    PartStartEvent,
    TextPart,
    TextPartDelta,
    ThinkingPart,
    ThinkingPartDelta,
    ToolCallPart,
)
from pydantic_ai.models import ModelRequestParameters
from pydantic_ai.models.openai import OpenAIChatModel, OpenAIStreamedResponse
from pydantic_ai.settings import ModelSettings

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

logger = structlog.get_logger(__name__)


class CairnlyOpenAIStreamedResponse(OpenAIStreamedResponse):
    """Convert gateway in-band setup errors back into Pydantic model errors."""

    def _validate_response(self) -> AsyncIterator[Any]:
        async def _iter() -> AsyncIterator[Any]:
            async for chunk in self._response:
                cairnly_error = getattr(chunk, "cairnly_error", None)
                model_extra = getattr(chunk, "model_extra", None)
                if cairnly_error is None and isinstance(model_extra, dict):
                    cairnly_error = model_extra.get("cairnly_error")
                if isinstance(cairnly_error, dict):
                    status_code = int(cairnly_error.get("status_code") or 500)
                    body = cairnly_error.get("error_body") or {
                        "error": {
                            "type": "upstream_error",
                            "message": cairnly_error.get("message")
                            or "Upstream LLM error",
                        }
                    }
                    raise ModelHTTPError(
                        status_code=status_code,
                        model_name=self._model_name,
                        body=body,
                    )
                yield chunk

        return _iter()


class StreamingOpenAIChatModel(OpenAIChatModel):
    """Route every request through the streaming gateway path.

    The api-gateway ``/llm/v1/chat/completions`` endpoint primarily emits SSE;
    non-streaming responses are an afterthought. Sub-agents call ``agent.run()``
    and would otherwise try to parse SSE bytes as a single ``ChatCompletion``.
    Redirect those through ``request_stream()`` and aggregate locally.
    """

    @property
    def _streamed_response_cls(self) -> type[OpenAIStreamedResponse]:
        return CairnlyOpenAIStreamedResponse

    @staticmethod
    def _map_tool_call(t: ToolCallPart) -> ChatCompletionMessageFunctionToolCallParam:
        """Keep malformed streamed arguments from poisoning a retry request.

        Pydantic AI intentionally retains incomplete argument text so its
        ``RetryPromptPart`` can tell the model what failed validation. OpenAI
        chat history still requires ``function.arguments`` to contain valid
        JSON, though, so encode Pydantic AI's invalid-input sentinel for the
        replayed assistant message while leaving the original part untouched.
        """

        try:
            t.args_as_dict(raise_if_invalid=True)
        except (AssertionError, ValueError):
            t = replace(t, args=t.args_as_dict())
        return OpenAIChatModel._map_tool_call(t)

    async def request(
        self,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        model_request_parameters: ModelRequestParameters,
    ) -> ModelResponse:
        async with self.request_stream(
            messages, model_settings, model_request_parameters
        ) as stream:
            is_subagent = _current_subagent_task_id.get() is not None
            async for event in stream:
                if not is_subagent:
                    continue
                if isinstance(event, PartStartEvent):
                    if isinstance(event.part, TextPart) and event.part.content:
                        await emit_subagent(
                            {"kind": "text_delta", "text": event.part.content}
                        )
                    elif isinstance(event.part, ThinkingPart) and event.part.content:
                        await emit_subagent(
                            {"kind": "thinking_delta", "text": event.part.content}
                        )
                elif isinstance(event, PartDeltaEvent):
                    if isinstance(event.delta, TextPartDelta):
                        await emit_subagent(
                            {"kind": "text_delta", "text": event.delta.content_delta}
                        )
                    elif isinstance(event.delta, ThinkingPartDelta):
                        await emit_subagent(
                            {
                                "kind": "thinking_delta",
                                "text": event.delta.content_delta,
                            }
                        )
            return stream.get()


def make_gateway_http_client(
    auth: httpx2.Auth | None = None,
    *,
    gateway_url: str | None = None,
    compression: GatewayGzipPolicy | None = None,
    delta: GatewayDeltaPolicy | None = None,
    wrapped_transport: httpx2.AsyncBaseTransport | None = None,
    sleep: RetrySleep | None = None,
) -> httpx2.AsyncClient:
    """Retrying gateway client; compression needs an explicit endpoint and capability.

    Deltas wrap compression, so an envelope or the full fallback is gzipped
    like any body, and retries resend the prepared bytes. Stream timing sits
    under the retries, so each attempt is timed (and logged) on its own.
    """

    def wrap(transport: httpx2.AsyncBaseTransport) -> httpx2.AsyncBaseTransport:
        if gateway_url:
            return GatewayDeltaTransport(
                GatewayGzipTransport(
                    transport,
                    gateway_url=gateway_url,
                    policy=compression if compression is not None else GatewayGzipPolicy(),
                ),
                gateway_url=gateway_url,
                policy=delta if delta is not None else GatewayDeltaPolicy(),
            )
        return transport

    def time_attempt(transport: httpx2.AsyncBaseTransport) -> httpx2.AsyncBaseTransport:
        if gateway_url:
            return GatewayStreamTimingTransport(transport, gateway_url=gateway_url)
        return transport

    return make_llm_http_client(
        auth=auth,
        wrapped_transport=wrapped_transport,
        sleep=sleep,
        transport_wrapper=wrap,
        attempt_wrapper=time_attempt,
    )
