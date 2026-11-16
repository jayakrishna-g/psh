"""An agent's settings are asked for once; after that the composer never waits."""

from __future__ import annotations

import asyncio

import pytest
from local_runtime.acp.answer_cache import AnswerCache


@pytest.mark.asyncio
async def test_an_old_answer_is_served_while_a_new_one_is_fetched():
    cache: AnswerCache[int] = AnswerCache(max_age=0.0)
    asked = []
    release = asyncio.Event()

    async def ask() -> int:
        asked.append(len(asked) + 1)
        if len(asked) > 1:
            await release.wait()
        return len(asked)

    # The first ask waits for the agent.
    assert await cache.get("claude", ask) == 1
    # Past its age the old answer comes back at once, and one refresh starts.
    assert await cache.get("claude", ask) == 1
    assert await cache.get("claude", ask) == 1
    release.set()
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    assert asked == [1, 2]
    assert await cache.get("claude", ask) == 2


@pytest.mark.asyncio
async def test_concurrent_first_asks_share_one_agent_start_and_fresh_ones_wait():
    cache: AnswerCache[str] = AnswerCache(max_age=600)
    starts = []

    async def ask() -> str:
        starts.append(1)
        await asyncio.sleep(0.01)
        return f"answer {len(starts)}"

    first = await asyncio.gather(*(cache.get("codex", ask) for _ in range(3)))
    assert first == ["answer 1"] * 3 and len(starts) == 1
    # Settings' check asks the agent again and keeps what it says.
    assert await cache.get("codex", ask, fresh=True) == "answer 2"
    assert await cache.get("codex", ask) == "answer 2"
    cache.forget(lambda key: key == "codex")
    assert await cache.get("codex", ask) == "answer 3"


@pytest.mark.asyncio
async def test_a_failed_refresh_keeps_the_last_answer():
    cache: AnswerCache[str] = AnswerCache(max_age=0.0)
    answers = iter(["kept"])

    async def ask() -> str:
        try:
            return next(answers)
        except StopIteration:
            raise RuntimeError("signed out") from None

    assert await cache.get("qoder", ask) == "kept"
    assert await cache.get("qoder", ask) == "kept"
    await asyncio.sleep(0)
    assert await cache.get("qoder", ask) == "kept"
