from __future__ import annotations

import asyncio

import pytest
from local_runtime.harness.live_output import LatestSnapshotPublisher


@pytest.mark.asyncio
async def test_output_bursts_build_only_the_snapshot_that_is_published() -> None:
    snapshots = []
    emitted = []
    latest = 0
    updated = asyncio.Event()

    def build(running, exit_code):
        payload = {"revision": latest, "running": running, "exit_code": exit_code}
        snapshots.append(payload)
        return payload

    async def emit(payload):
        emitted.append(payload)
        if payload["running"] and payload["revision"] == 1000:
            updated.set()

    publisher = LatestSnapshotPublisher(
        build_payload=build,
        emit=emit,
        interval_seconds=0.01,
        finish_timeout_seconds=0.2,
    )
    publisher.start()
    try:
        for revision in range(1, 1001):
            latest = revision
            publisher.request_update()
        await asyncio.wait_for(updated.wait(), timeout=1)
    finally:
        await publisher.finish(0)
    assert snapshots == emitted
    assert len(snapshots) == 3  # start, coalesced update, completion
