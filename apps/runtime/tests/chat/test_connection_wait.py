"""The connection limit counts elapsed time, including slow probes."""

import asyncio

import httpx
import pytest
from local_runtime.chat.connection_wait import ModelConnectionWait, RecoveryAborted


async def _never(_endpoint):
    await asyncio.sleep(10)
    return True


async def _offline(_endpoint):
    return False


async def _noop():
    pass


@pytest.mark.parametrize("probe", [_never, _offline], ids=["slow_probe", "sleep"])
async def test_wait_stops_at_the_deadline(probe):
    wait = ModelConnectionWait(probe=probe, max_wait=0.05)
    wait.transport_failed(httpx.ConnectError("offline"))
    with pytest.raises(RecoveryAborted, match="unreachable"):
        await asyncio.wait_for(wait.wait("https://provider.test", on_wait=_noop), 5)


def test_a_raw_connection_error_needs_a_probe():
    # openai 3 leaves it unwrapped (it wrapped every transport error before).
    wait = ModelConnectionWait(probe=_offline)
    wait.transport_failed(ConnectionRefusedError("offline"))
    assert wait.needs_probe


async def test_wait_without_a_limit_ends_when_the_endpoint_answers():
    probes = 0

    async def probe(_endpoint):
        nonlocal probes
        probes += 1
        return probes == 3

    async def no_sleep(_delay):
        pass

    wait = ModelConnectionWait(probe=probe, sleep=no_sleep)
    wait.transport_failed(httpx.ConnectError("offline"))
    assert await wait.wait("https://provider.test", on_wait=_noop) is True
    assert probes == 3
    assert not wait.needs_probe
