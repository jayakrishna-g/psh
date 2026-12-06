"""A2A 1.0 JSON-RPC client using the Runtime's governed HTTP transport.

The wire contract follows the official v1 protobuf JSON representation. No
Cairnly session credential is sent to an agent, and Agent Cards cannot redirect
the configured credential to another origin.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

import httpx2

from local_runtime.bots.adapters.transport import AdapterTransport
from local_runtime.bots.config import A2ABot
from local_runtime.bots.errors import BotError
from local_runtime.bots.streaming import MAX_FRAME_BYTES, MAX_REPLY_CHARS, _sse_data
from local_runtime.network.http import make_http_client, make_local_http_client

COMPLETED = "TASK_STATE_COMPLETED"
WORKING = {"TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"}
STATES = WORKING | {
    COMPLETED,
    "TASK_STATE_FAILED",
    "TASK_STATE_CANCELED",
    "TASK_STATE_REJECTED",
    "TASK_STATE_INPUT_REQUIRED",
    "TASK_STATE_AUTH_REQUIRED",
}


def protocol_error() -> BotError:
    return BotError(
        502,
        "bots_endpoint_protocol",
        "The A2A agent returned an unsupported or incomplete response.",
    )


def _origin(url: str) -> tuple[str, str | None, int]:
    parsed = urlsplit(url)
    return (
        parsed.scheme,
        parsed.hostname,
        parsed.port if parsed.port is not None else (443 if parsed.scheme == "https" else 80),
    )


def _check_response(response: httpx2.Response) -> None:
    if response.status_code in {401, 403}:
        raise BotError(
            403, "bots_endpoint_auth", "The A2A agent rejected its configured credentials."
        )
    if response.status_code == 429:
        raise BotError(429, "bots_endpoint_rate_limited", "The A2A agent is rate limited.")
    if response.status_code != 200:
        raise BotError(502, "bots_endpoint_unavailable", "The A2A endpoint is unavailable.")


async def _json(response: httpx2.Response, max_bytes: int = MAX_FRAME_BYTES) -> dict[str, Any]:
    _check_response(response)
    data = bytearray()
    async for chunk in response.aiter_bytes():
        data.extend(chunk)
        if len(data) > max_bytes:
            raise protocol_error()
    try:
        value = json.loads(data)
    except (ValueError, RecursionError):
        raise protocol_error() from None
    if not isinstance(value, dict):
        raise protocol_error()
    return value


def _result(payload: dict[str, Any], request_id: str) -> dict[str, Any]:
    if payload.get("jsonrpc") != "2.0" or payload.get("id") != request_id or "error" in payload:
        raise protocol_error()
    value = payload.get("result")
    if not isinstance(value, dict):
        raise protocol_error()
    return value


def _parts(parts: Any) -> str:
    if not isinstance(parts, list) or not parts:
        raise protocol_error()
    text = []
    for part in parts:
        if not isinstance(part, dict) or not isinstance(part.get("text"), str):
            raise protocol_error()
        if any(key in part for key in ("raw", "url", "data")):
            raise protocol_error()
        text.append(part["text"])
    return "".join(text)


@dataclass
class A2ASnapshot:
    text: str
    state: dict[str, Any]


class A2AClient:
    def __init__(
        self,
        bot: A2ABot,
        api_key: str | None,
        *,
        local_app: Any = None,
        authorize: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self.bot = bot
        self.headers = {"Accept": "application/json, text/event-stream", "A2A-Version": "1.0"}
        if api_key:
            self.headers["Authorization"] = f"Bearer {api_key}"
        self.url: str | None = None
        self.tenant: str | None = None
        self.streaming = False
        self.local_app = local_app
        self.authorize = authorize

    def _http(self, timeout: httpx2.Timeout | float) -> httpx2.AsyncClient:
        if self.local_app is not None:
            return make_local_http_client(
                timeout=timeout,
                follow_redirects=False,
                transport=AdapterTransport(app=self.local_app),
            )
        return make_http_client(timeout=timeout, follow_redirects=False)

    async def invoke(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        async with self._http(45) as client:
            await self._card(client)
            return await self._rpc(client, method, params)

    async def inspect_card(self) -> dict[str, Any]:
        """Validate the connection without sending a message to the agent."""
        async with self._http(15) as client:
            return await self._card(client)

    async def query(self, operation: str, data: dict[str, Any]) -> dict[str, Any]:
        """Conversation-content extension; content remains an A2A data part."""
        params = {
            "message": {
                "messageId": str(uuid4()),
                "role": "ROLE_USER",
                "parts": [
                    {
                        "data": {"operation": operation, **data},
                        "mediaType": "application/vnd.cairnly.bot-query+json",
                    }
                ],
            }
        }
        async with self._http(45) as client:
            await self._card(client)
            result = await self._rpc(client, "SendMessage", params, max_bytes=16 * 1024 * 1024)
        parts = result.get("message", {}).get("parts", [])
        if len(parts) != 1 or not isinstance(parts[0].get("data"), dict):
            raise protocol_error()
        return parts[0]["data"]

    def _local_error(self, payload: dict[str, Any]) -> None:
        if self.local_app is not None and isinstance(payload.get("error"), dict):
            details = payload["error"].get("data", [])
            if details and details[0].get("@type") == "type.cairnly/bot-error":
                error = details[0]
                raise BotError(error["status"], error["code"], error["message"])

    async def _card(self, client: httpx2.AsyncClient) -> dict[str, Any]:
        if self.authorize is not None:
            await self.authorize()
        async with client.stream("GET", self.bot.agent_card_url, headers=self.headers) as response:
            card = await _json(response)
        self._local_error(card)
        interfaces = card.get("supportedInterfaces", [])
        if not isinstance(interfaces, list):
            raise protocol_error()
        interface = next(
            (
                item
                for item in interfaces
                if isinstance(item, dict)
                and item.get("protocolBinding") == "JSONRPC"
                and item.get("protocolVersion") == "1.0"
            ),
            None,
        )
        if interface is None:
            raise BotError(
                502, "bots_a2a_unsupported", "This agent must offer A2A 1.0 over JSON-RPC."
            )
        url = interface.get("url")
        try:
            if not isinstance(url, str):
                raise ValueError
            A2ABot.validate_card_url(url)
            if _origin(url) != _origin(self.bot.agent_card_url):
                raise ValueError
        except ValueError:
            raise BotError(
                502,
                "bots_endpoint_protocol",
                "The Agent Card endpoint must have the same origin as its configured card.",
            ) from None
        capabilities = card.get("capabilities")
        if not isinstance(capabilities, dict):
            raise protocol_error()
        if any(
            isinstance(extension, dict) and extension.get("required")
            for extension in capabilities.get("extensions", [])
        ):
            raise BotError(
                502, "bots_a2a_unsupported", "This agent requires an unsupported A2A extension."
            )
        self.url = url
        self.tenant = interface.get("tenant") or None
        self.streaming = capabilities.get("streaming") is True
        return card

    async def _rpc(
        self,
        client: httpx2.AsyncClient,
        method: str,
        params: dict[str, Any],
        *,
        max_bytes: int = MAX_FRAME_BYTES,
    ) -> dict[str, Any]:
        if self.authorize is not None:
            await self.authorize()
        request_id = str(uuid4())
        if self.url is None:
            raise protocol_error()
        if self.tenant:
            params = {**params, "tenant": self.tenant}
        async with client.stream(
            "POST",
            self.url,
            headers=self.headers,
            json={"jsonrpc": "2.0", "id": request_id, "method": method, "params": params},
        ) as response:
            payload = await _json(response, max_bytes)
            self._local_error(payload)
            return _result(payload, request_id)

    async def snapshots(
        self, text: str, request_id: str, saved: dict[str, Any], previous: dict[str, Any]
    ) -> AsyncGenerator[A2ASnapshot, None]:
        state = dict(saved)
        artifacts: dict[str, str] = {}
        answer = ""

        def consume(payload: dict[str, Any]) -> A2ASnapshot:
            nonlocal answer
            task = payload.get("task")
            message = payload.get("message")
            update = payload.get("statusUpdate")
            artifact_update = payload.get("artifactUpdate")
            if sum(value is not None for value in (task, message, update, artifact_update)) != 1:
                raise protocol_error()
            item = task or update or artifact_update or message
            if not isinstance(item, dict):
                raise protocol_error()
            task_id = task.get("id") if isinstance(task, dict) else item.get("taskId")
            context_id = item.get("contextId")
            if task_id:
                if not isinstance(task_id, str) or state.get("task_id") not in {None, task_id}:
                    raise protocol_error()
                state["task_id"] = task_id
            if context_id:
                if not isinstance(context_id, str) or state.get("context_id") not in {
                    None,
                    context_id,
                }:
                    raise protocol_error()
                state["context_id"] = context_id
            if task or update:
                status = item.get("status", {}).get("state")
                if status not in STATES:
                    raise protocol_error()
                state["status"] = status
            if task:
                artifacts.clear()
                for artifact in task.get("artifacts", []):
                    artifacts[artifact["artifactId"]] = _parts(artifact.get("parts"))
                history = [
                    entry for entry in task.get("history", []) if entry.get("role") == "ROLE_AGENT"
                ]
                if not artifacts and history:
                    answer = _parts(history[-1].get("parts"))
            if artifact_update:
                artifact = item.get("artifact", {})
                artifact_id = artifact.get("artifactId")
                if not isinstance(artifact_id, str):
                    raise protocol_error()
                content = _parts(artifact.get("parts"))
                artifacts[artifact_id] = (
                    artifacts.get(artifact_id, "") if item.get("append") else ""
                ) + content
            if message:
                if item.get("role") != "ROLE_AGENT":
                    raise protocol_error()
                answer = _parts(item.get("parts"))
                state["status"] = COMPLETED
            if artifacts:
                answer = "\n\n".join(artifacts.values())
            if state.get("status") in {"TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"}:
                prompt = item.get("status", {}).get("message")
                if isinstance(prompt, dict):
                    answer = _parts(prompt.get("parts"))
            if len(answer) > MAX_REPLY_CHARS or len(artifacts) > 32:
                raise protocol_error()
            return A2ASnapshot(answer, dict(state))

        timeout = httpx2.Timeout(
            connect=10, read=min(45, self.bot.timeout_seconds), write=15, pool=10
        )
        try:
            async with self._http(timeout) as client:
                await self._card(client)
                if self.url is None:
                    raise protocol_error()
                if state.get("task_id"):
                    snapshot = consume(
                        {"task": await self._rpc(client, "GetTask", {"id": state["task_id"]})}
                    )
                    yield snapshot
                elif state.get("sent"):
                    raise BotError(
                        409,
                        "bots_delivery_unknown",
                        "The previous A2A delivery is uncertain. It will not be sent again.",
                    )
                else:
                    state["sent"] = True
                    if previous.get("context_id"):
                        state["context_id"] = previous["context_id"]
                    message = {
                        "messageId": request_id,
                        "role": "ROLE_USER",
                        "parts": [{"text": text}],
                    }
                    if state.get("context_id"):
                        message["contextId"] = state["context_id"]
                    if previous.get("status") in {
                        "TASK_STATE_INPUT_REQUIRED",
                        "TASK_STATE_AUTH_REQUIRED",
                    } and previous.get("task_id"):
                        state["task_id"] = previous["task_id"]
                        message["taskId"] = state["task_id"]
                    # The consumer persists this claim before allowing the POST.
                    yield A2ASnapshot("", dict(state))
                    params = {
                        "message": message,
                        "configuration": {
                            "acceptedOutputModes": ["text/plain", "text/markdown"],
                            "returnImmediately": True,
                        },
                    }
                    if self.streaming:
                        if self.authorize is not None:
                            await self.authorize()
                        rpc_id = str(uuid4())
                        if self.tenant:
                            params["tenant"] = self.tenant
                        async with client.stream(
                            "POST",
                            self.url,
                            headers=self.headers,
                            json={
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "method": "SendStreamingMessage",
                                "params": params,
                            },
                        ) as response:
                            _check_response(response)
                            if (
                                not response.headers.get("Content-Type", "")
                                .lower()
                                .startswith("text/event-stream")
                            ):
                                raise protocol_error()
                            async for frame in _sse_data(response):
                                try:
                                    payload = json.loads(frame)
                                except (ValueError, RecursionError):
                                    raise protocol_error() from None
                                self._local_error(payload)
                                yield consume(_result(payload, rpc_id))
                                if state.get("status") not in WORKING | {None}:
                                    break
                    else:
                        yield consume(await self._rpc(client, "SendMessage", params))
                while state.get("status") in WORKING:
                    if not state.get("task_id"):
                        raise protocol_error()
                    await asyncio.sleep(2)
                    yield consume(
                        {"task": await self._rpc(client, "GetTask", {"id": state["task_id"]})}
                    )
                status = state.get("status")
                if status != COMPLETED:
                    code = {
                        "TASK_STATE_INPUT_REQUIRED": "bots_a2a_input_required",
                        "TASK_STATE_AUTH_REQUIRED": "bots_endpoint_auth",
                        "TASK_STATE_CANCELED": "bots_reply_cancelled",
                    }.get(status, "bots_a2a_task_failed")
                    raise BotError(502, code, "The A2A task did not complete successfully.")
                if not answer:
                    raise protocol_error()
        except (httpx2.HTTPError, OSError):
            raise BotError(
                502,
                "bots_endpoint_unavailable",
                "The A2A connection was interrupted. Reconnect to the existing task.",
            ) from None

    async def cancel(self, task_id: str) -> None:
        async with self._http(5) as client:
            await self._card(client)
            task = await self._rpc(client, "CancelTask", {"id": task_id})
            if task.get("status", {}).get("state") != "TASK_STATE_CANCELED":
                raise BotError(
                    409, "bots_a2a_cancel_rejected", "The A2A agent did not confirm cancellation."
                )
