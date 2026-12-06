"""OpenAI-compatible backends behind the same private A2A boundary."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route

from local_runtime.bots.adapters.completions_client import completion_texts
from local_runtime.bots.config import ChatCompletionsBot
from local_runtime.bots.errors import BotError


class CompletionA2AAdapter:
    def __init__(
        self,
        bot: ChatCompletionsBot,
        previous: list[Any],
        api_key: str | None,
        validate: Callable[[], Awaitable[None]],
    ) -> None:
        self.bot, self.previous, self.api_key, self.validate = bot, previous, api_key, validate
        self.url = f"http://bot-adapter.internal/bots/{bot.id}/a2a"
        self.app = Starlette(routes=[Route("/{path:path}", self.handle, methods=["GET", "POST"])])
        self.task_id: str | None = None
        self.state = "TASK_STATE_SUBMITTED"
        self.stream_task: asyncio.Task[Any] | None = None

    async def handle(self, request: Request) -> JSONResponse | StreamingResponse:
        await self.validate()
        if request.method == "GET":
            return JSONResponse(
                {
                    "name": self.bot.name,
                    "description": self.bot.description,
                    "version": "1.0.0",
                    "supportedInterfaces": [
                        {"url": self.url, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}
                    ],
                    "capabilities": {"streaming": True},
                    "defaultInputModes": ["text/plain"],
                    "defaultOutputModes": ["text/plain"],
                    "skills": [
                        {
                            "id": "chat",
                            "name": "Chat",
                            "description": self.bot.description,
                            "tags": ["chat"],
                        }
                    ],
                }
            )
        body = await request.json()
        if body.get("method") == "CancelTask":
            if body.get("params", {}).get("id") != self.task_id or self.state in {
                "TASK_STATE_COMPLETED",
                "TASK_STATE_FAILED",
            }:
                return JSONResponse(
                    {
                        "jsonrpc": "2.0",
                        "id": body.get("id"),
                        "error": {"code": -32002, "message": "The task cannot be canceled"},
                    }
                )
            self.state = "TASK_STATE_CANCELED"
            if self.stream_task and not self.stream_task.done():
                self.stream_task.cancel()
                await asyncio.gather(self.stream_task, return_exceptions=True)
            return JSONResponse(
                {
                    "jsonrpc": "2.0",
                    "id": body.get("id"),
                    "result": {
                        "id": self.task_id,
                        "contextId": self.bot.conversation_key,
                        "status": {"state": self.state},
                    },
                }
            )
        if body.get("method") != "SendStreamingMessage":
            return JSONResponse(
                {
                    "jsonrpc": "2.0",
                    "id": body.get("id"),
                    "error": {"code": -32601, "message": "Method not found"},
                }
            )
        return StreamingResponse(self.stream(body), media_type="text/event-stream")

    async def stream(self, body: dict[str, Any]) -> AsyncIterator[str]:
        rpc_id = body["id"]
        message = body["params"]["message"]
        request_id = message["messageId"]
        self.task_id = request_id
        self.stream_task = asyncio.current_task()
        self.state = "TASK_STATE_WORKING"
        text = message["parts"][0]["text"]
        context_id = self.bot.conversation_key

        def frame(result: dict[str, Any]) -> str:
            return (
                "data: " + json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": result}) + "\n\n"
            )

        try:
            await self.validate()
            context = []
            remaining = 120_000 - len(self.bot.system_prompt) - len(text)
            for turn in self.previous:
                if turn.request_id == request_id:
                    continue
                size = len(turn.user_text) + len(turn.assistant_text)
                if size > remaining:
                    break
                remaining -= size
                pair = [{"role": "user", "content": turn.user_text}]
                if turn.assistant_text:
                    pair.append({"role": "assistant", "content": turn.assistant_text})
                context = pair + context
            if self.bot.system_prompt:
                context.insert(0, {"role": "system", "content": self.bot.system_prompt})
            context.append({"role": "user", "content": text})
            yield frame(
                {
                    "task": {
                        "id": request_id,
                        "contextId": context_id,
                        "status": {"state": "TASK_STATE_WORKING"},
                    }
                }
            )
            await self.validate()
            async for chunk in completion_texts(self.bot, context, self.api_key):
                yield frame(
                    {
                        "artifactUpdate": {
                            "taskId": request_id,
                            "contextId": context_id,
                            "artifact": {"artifactId": "answer", "parts": [{"text": chunk}]},
                            "append": True,
                        }
                    }
                )
            self.state = "TASK_STATE_COMPLETED"
            yield frame(
                {
                    "statusUpdate": {
                        "taskId": request_id,
                        "contextId": context_id,
                        "status": {"state": self.state},
                    }
                }
            )
        except BotError as error:
            self.state = "TASK_STATE_FAILED"
            yield (
                "data: "
                + json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "error": {
                            "code": -32603,
                            "message": error.message,
                            "data": [
                                {
                                    "@type": "type.cairnly/bot-error",
                                    "status": error.status,
                                    "code": error.code,
                                    "message": error.message,
                                }
                            ],
                        },
                    }
                )
                + "\n\n"
            )
