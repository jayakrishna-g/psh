"""CPU engagement profile: drive one long conversation per harness mode and
sample the process CPU on a fixed grid.

The question this file answers: during a long conversation, how much CPU does
the runtime actually burn — average and peak — and does the harness mode move
that number? Plan mode (read-only, permission evaluator on, mutating tools
hidden) is compared against skip-permissions/dangerous-edit (no evaluator, no
approvals) under an identical scripted workload, so the measured delta is the
mode machinery and nothing else.

Marker ``cpu_engagement`` keeps this out of every local/CI suite exactly like
``nightly_soak`` (the runtime-rest catch-all deselects the marker): the
smallest meaningful window is minutes by design. Collect it directly — or via
the ``cpu-engagement`` suite — with the knobs:

- ``PSH_CPU_MODES``            comma list, default ``plan,dangerous-edit``
- ``PSH_CPU_DURATION_SECONDS`` per-mode wall-clock budget, default 45 (a
  smoke pass; the engagement report runs 600 — one 10-minute conversation
  per mode)
- ``PSH_CPU_SAMPLE_INTERVAL``  seconds between samples, default 10, clamped
  to [1, 60]: below 1 second the sampling calls themselves start to contend
  with the turn loop, and above 60 seconds a 10-minute window holds too few
  points for a p95 to mean anything. The interval is a measurement grid, not
  a load knob — it never changes what the conversation does.
- ``PSH_CPU_REPORT_DIR``       output dir (default: pytest tmp_path)

The conversation is the real engine — a real ``ChatAgent`` over a real
SQLite-backed message store — driven by a scripted model that repeats
``read a file`` + ``stream a reply`` every turn. The same script plays in
both modes, and the read is allowed in both, so both modes complete the same
work through different permission paths. History stays bounded the production
way: the scripted model also serves as ``subagent_model``, so the context
capability rides along and compaction really happens (an unbounded history
would measure the O(N) history-reload cost of a chat no real user can have).

CPU is the pytest process's own ``psutil.Process.cpu_percent`` — in this
fixture the runtime *is* this process. 100% means one core fully busy; a
multi-threaded turn can exceed it. There is deliberately no ``gc.collect()``
on the sampling path: a collection burns CPU inside the measured window and
biases the very number being reported (the leak soak collects because it
measures retention; this profile measures engagement). Samples append to
JSONL unbuffered (the P1 sampler's kill-safety property) and the verdict
lines print to the console so they survive where report files do not — the
CI runner deletes the container workdir as soon as the task exits.
"""

from __future__ import annotations

import gc
import json
import logging
import math
import os
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import psutil
import pytest
import structlog
from local_runtime.persistence.sql.models import ChatModel

from tests.integration.conftest import SeededStore
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent

pytestmark = pytest.mark.cpu_engagement


@pytest.fixture(autouse=True, scope="module")
def _warnings_only_logging() -> Iterator[None]:
    """Keep only warnings while this module's tests run.

    The turn loop's debug logging is megabytes per dense loop; logging volume
    is not part of "a conversation's CPU" and would drown the signal. The
    filter is set here rather than at import, because collecting this module
    (even with its tests deselected) would otherwise silence INFO and DEBUG
    for every later test in the same process.
    """
    previous = structlog.get_config()
    structlog.configure(wrapper_class=structlog.make_filtering_bound_logger(logging.WARNING))
    try:
        yield
    finally:
        structlog.configure(**previous)


# Sample-interval bounds: the measurement grid must stay coarse enough not to
# contend with the loop and fine enough for stable percentiles.
INTERVAL_MIN_SECONDS = 1.0
INTERVAL_MAX_SECONDS = 60.0
DEFAULT_INTERVAL_SECONDS = 10.0


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    return float(raw) if raw else default


def _percentile(values: list[float], pct: float) -> float:
    """Nearest-rank percentile: p95 of n samples is the ceil(0.95*n)-th."""
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, math.ceil(pct / 100.0 * len(ordered)))
    return ordered[min(rank, len(ordered)) - 1]


def _private_bytes(proc: psutil.Process) -> int:
    """Private bytes when the platform reports it, else RSS (the plan's rule)."""
    try:
        full = proc.memory_full_info()
        private = getattr(full, "private", None) or getattr(full, "uss", None)
        if private is not None:
            return int(private)
    except Exception:
        pass
    return proc.memory_info().rss


async def _seed_chat(seeded: SeededStore, chat_id: str) -> None:
    """A fresh chat row + stores for one mode, so the second mode does not run
    on top of the first mode's history (an order bias no real user has)."""
    async with seeded.session_factory() as session:
        session.add(
            ChatModel(
                id=chat_id,
                user_id="user1",
                workspace_id=seeded.workspace_id,
                title=f"cpu engagement {chat_id}",
            )
        )
        await session.commit()
    await seeded.message_store.init_chat(workspace_id=seeded.workspace_id, chat_id=chat_id)
    seeded.meta_store.init_chat(workspace_id=seeded.workspace_id, chat_id=chat_id)


async def _profile_mode(
    seeded: SeededStore,
    ws_root: Path,
    mode: str,
    *,
    duration_seconds: float,
    interval_seconds: float,
) -> dict[str, Any]:
    """Drive one long conversation in ``mode``; return samples + stats."""
    chat_id = f"cpu-engagement-{mode}"
    await _seed_chat(seeded, chat_id)

    ws = ws_root / mode
    ws.mkdir(parents=True, exist_ok=True)
    # The read tool's payload: a real file read (allowed in both modes, so
    # the permission paths run but neither turn is denied).
    note = ws / "note.txt"
    note.write_text("cpu engagement probe payload line\n" * 40, encoding="utf-8")

    llm = ScriptedLLM(
        [
            tool_step("read", {"path": "note.txt", "limit": 40}),
            text_step("engagement reply " + "x" * 512, chunks=4),
        ],
        record=False,  # the mock's received log is O(N²) in a dense loop
    )
    agent = _build_turn_agent(seeded, ws, llm, mode=mode, chat_id=chat_id, subagent_model=llm.model)

    proc = psutil.Process()
    proc.cpu_percent(interval=None)  # seed the diff baseline
    samples: list[dict[str, Any]] = []
    turns = 0
    compactions = 0
    started = time.monotonic()
    deadline = started + duration_seconds
    next_sample = started + interval_seconds
    while time.monotonic() < deadline:
        async for ev in agent.run_turn(prompt=f"cpu engagement turn {turns}"):
            if ev.get("type") == "compaction":
                compactions += 1
        turns += 1
        # The helper's MagicMock chat service records every call; over a dense
        # loop that log grows unboundedly and pollutes the measurement (the
        # leak soak trims it on its rebuild cadence for the same reason).
        if turns % 200 == 0:
            chat_service = agent._chat_service
            if isinstance(chat_service, MagicMock):
                chat_service.reset_mock()
        now = time.monotonic()
        if now >= next_sample:
            samples.append(
                {
                    "mode": mode,
                    "ts": round(now - started, 3),
                    "cpu_percent": round(proc.cpu_percent(interval=None), 2),
                    "private_bytes": _private_bytes(proc),
                    "turns": turns,
                }
            )
            next_sample = now + interval_seconds

    cpu_values = [float(s["cpu_percent"]) for s in samples]
    stats: dict[str, Any] = {
        "mode": mode,
        "duration_seconds": round(time.monotonic() - started, 1),
        "interval_seconds": interval_seconds,
        "samples": len(samples),
        "turns": turns,
        "turns_per_second": round(turns / max(1e-9, time.monotonic() - started), 2),
        "compactions": compactions,
        "cpu_avg_percent": round(sum(cpu_values) / len(cpu_values), 2) if cpu_values else 0.0,
        "cpu_min_percent": round(min(cpu_values), 2) if cpu_values else 0.0,
        "cpu_p50_percent": round(_percentile(cpu_values, 50), 2),
        "cpu_p95_percent": round(_percentile(cpu_values, 95), 2),
        "cpu_max_percent": round(max(cpu_values), 2) if cpu_values else 0.0,
        "private_start_bytes": samples[0]["private_bytes"] if samples else 0,
        "private_end_bytes": samples[-1]["private_bytes"] if samples else 0,
        "private_max_bytes": max((s["private_bytes"] for s in samples), default=0),
    }
    # Release the mode's agent before the next one builds, so mode 2 does not
    # run on a heap shaped by mode 1. Outside the measured window, so a full
    # collection is fine here (unlike on the sampling path).
    del agent
    del llm
    gc.collect()
    return {"stats": stats, "samples": samples}


async def test_cpu_engagement_by_mode(seeded: SeededStore, tmp_path: Path) -> None:
    modes = [m.strip() for m in os.environ.get("PSH_CPU_MODES", "plan,dangerous-edit").split(",") if m.strip()]
    assert modes, "PSH_CPU_MODES must name at least one harness mode"
    duration_seconds = _env_float("PSH_CPU_DURATION_SECONDS", 45.0)
    # The grid is clamped, not rejected: a knob outside the range still runs,
    # at the nearest usable grid (the bounds exist for the measurement, not
    # for the caller).
    interval_seconds = min(
        INTERVAL_MAX_SECONDS,
        max(INTERVAL_MIN_SECONDS, _env_float("PSH_CPU_SAMPLE_INTERVAL", DEFAULT_INTERVAL_SECONDS)),
    )
    report_dir = Path(os.environ["PSH_CPU_REPORT_DIR"]) if os.environ.get("PSH_CPU_REPORT_DIR") else tmp_path
    report_dir.mkdir(parents=True, exist_ok=True)

    by_mode: dict[str, dict[str, Any]] = {}
    for mode in modes:
        result = await _profile_mode(
            seeded,
            tmp_path / "wsroot",
            mode,
            duration_seconds=duration_seconds,
            interval_seconds=interval_seconds,
        )
        by_mode[mode] = result
        samples_path = report_dir / f"cpu-{mode}-samples.jsonl"
        samples_path.write_text(
            "".join(json.dumps(s) + "\n" for s in result["samples"]),
            encoding="utf-8",
        )

    assert all(len(r["samples"]) >= 2 for r in by_mode.values()), (
        "not enough samples for percentiles: raise PSH_CPU_DURATION_SECONDS or lower PSH_CPU_SAMPLE_INTERVAL"
    )

    summary = {
        "duration_seconds_per_mode": duration_seconds,
        "interval_seconds": interval_seconds,
        "modes": {m: r["stats"] for m, r in by_mode.items()},
    }
    if len(modes) >= 2:
        first, second = by_mode[modes[0]]["stats"], by_mode[modes[1]]["stats"]
        summary["delta"] = {
            "baseline_mode": modes[0],
            "compare_mode": modes[1],
            "cpu_avg_percent": round(second["cpu_avg_percent"] - first["cpu_avg_percent"], 2),
            "cpu_p50_percent": round(second["cpu_p50_percent"] - first["cpu_p50_percent"], 2),
            "cpu_p95_percent": round(second["cpu_p95_percent"] - first["cpu_p95_percent"], 2),
            "cpu_max_percent": round(second["cpu_max_percent"] - first["cpu_max_percent"], 2),
        }
    (report_dir / "cpu-engagement-summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    # Verdict lines for the console log: the CI runner deletes the container
    # workdir as soon as the task exits, so the numbers — and the curves —
    # must also ride stdout to be readable the next morning.
    print("CPU ENGAGEMENT", json.dumps(summary, sort_keys=True))
    for mode, result in by_mode.items():
        print(
            f"CPU SAMPLES {mode}",
            json.dumps(result["samples"], separators=(",", ":")),
        )
