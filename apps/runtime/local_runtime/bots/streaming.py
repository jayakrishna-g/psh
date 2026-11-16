"""Bounded SSE framing shared by A2A and provider adapters."""

from __future__ import annotations

from collections.abc import AsyncIterator

import httpx2

from local_runtime.bots.errors import BotError

MAX_REPLY_CHARS = 65_536
MAX_FRAME_BYTES = 262_144
MAX_STREAM_BYTES = 8 * 1024 * 1024


def _protocol() -> BotError:
    return BotError(
        502, "bots_endpoint_protocol", "The bot returned an unsupported or incomplete reply."
    )


async def _sse_data(response: httpx2.Response) -> AsyncIterator[str]:
    pending = bytearray()
    data: list[str] = []
    frame_bytes = total = 0
    async for chunk in response.aiter_bytes():
        total += len(chunk)
        if total > MAX_STREAM_BYTES:
            raise _protocol()
        pending.extend(chunk)
        while b"\n" in pending:
            raw, _, tail = pending.partition(b"\n")
            pending = bytearray(tail)
            frame_bytes += len(raw) + 1
            if frame_bytes > MAX_FRAME_BYTES:
                raise _protocol()
            try:
                line = raw.rstrip(b"\r").decode("utf-8")
            except UnicodeError:
                raise _protocol() from None
            if not line:
                if data:
                    yield "\n".join(data)
                data = []
                frame_bytes = 0
            elif line.startswith("data:"):
                data.append(line[5:].lstrip(" "))
        if len(pending) + frame_bytes > MAX_FRAME_BYTES:
            raise _protocol()
    if pending:
        try:
            line = pending.decode("utf-8").rstrip("\r")
        except UnicodeError:
            raise _protocol() from None
        if line.startswith("data:"):
            data.append(line[5:].lstrip(" "))
    if data:
        yield "\n".join(data)
