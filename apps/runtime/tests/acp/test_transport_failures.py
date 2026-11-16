"""Independent wire-level regressions for corrupted or stalled agent processes."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest
from local_runtime.acp import AcpClient, AcpHarnessConfig

PEER = Path(__file__).parent / "fixtures" / "raw_agent.py"


def configuration(*args: str) -> AcpHarnessConfig:
    return AcpHarnessConfig(
        name="independent-peer",
        command=sys.executable,
        args=(str(PEER), *args),
        cancel_timeout=0.1,
        shutdown_timeout=0.2,
    )


@pytest.mark.asyncio
async def test_cancel_is_bounded_even_when_the_agent_stops_reading_stdin(tmp_path: Path) -> None:
    async with AcpClient(configuration("--stop-reading")) as client:
        session = await client.new_session(tmp_path)
        prompt = asyncio.create_task(client.prompt(session.session_id, "x" * 2_000_000))
        try:
            # Yield once to admit the prompt before issuing Stop.
            await asyncio.sleep(0)
            async with asyncio.timeout(3):
                with pytest.raises(TimeoutError, match="process was stopped"):
                    await client.cancel(session.session_id)
            with pytest.raises(ConnectionError):
                await prompt
        finally:
            prompt.cancel()
            await asyncio.gather(prompt, return_exceptions=True)


@pytest.mark.asyncio
async def test_invalid_output_never_becomes_a_successfully_completed_turn(tmp_path: Path) -> None:
    async with AcpClient(configuration("--invalid-update")) as client:
        session = await client.new_session(tmp_path)
        with pytest.raises(RuntimeError, match="session update"):
            await client.prompt(session.session_id, "hello")


@pytest.mark.asyncio
async def test_a_duplicate_native_session_id_cannot_replace_another_binding(tmp_path: Path) -> None:
    async with AcpClient(configuration("--duplicate-session")) as client:
        await client.new_session(tmp_path)
        with pytest.raises(RuntimeError, match="duplicate session"):
            await client.new_session(tmp_path)
