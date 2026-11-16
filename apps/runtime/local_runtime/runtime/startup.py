"""Runtime-owned startup progress; soft expectations never interrupt storage work."""
from __future__ import annotations

import json
import math
import os
import time
from typing import TYPE_CHECKING

import psutil
from local_runtime.runtime.process_identity import recorded_process_matches

if TYPE_CHECKING:
    from local_runtime.settings import RuntimeSettings

# Individual probes retain their one-second network deadline. These are soft
# phase expectations, not permission to stop, restore or replace a worker.
STARTUP_EXPECTATIONS = {
    "waiting_for_operation": 30,
    "waiting_for_process": 10,
    "initializing": 120,
    "migrating": 480,
    "initializing_services": 120,
    "opening_storage": 120,
    "recovering_scratchpad": 120,
    "recovering_prompts": 120,
    "waiting_for_health": 30,
    "waiting_for_ready": 30,
}


def publish_startup_phase(settings: RuntimeSettings, phase: str) -> None:
    path = settings.lock_path.with_suffix(".startup.json")
    try:
        record = {"pid": os.getpid(), "process_started_at": psutil.Process().create_time(),
                  "phase": phase, "since": time.time()}
        tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        tmp.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(record), encoding="utf-8")
        os.replace(tmp, path)
    except (OSError, psutil.Error):
        # Progress is advisory. The daemon's lock and readiness remain the
        # authority when progress cannot be published (for example disk full).
        pass


def startup_progress(settings: RuntimeSettings, pid: int, launch: dict, default_phase: str) -> dict:
    phase, since = default_phase, launch.get("process_started_at", time.time())
    try:
        record = json.loads(settings.lock_path.with_suffix(".startup.json").read_text(encoding="utf-8"))
        if (isinstance(record, dict) and record.get("pid") == pid
                and isinstance(record.get("phase"), str) and record["phase"] in STARTUP_EXPECTATIONS
                and isinstance(record.get("since"), int | float) and math.isfinite(record["since"])
                and recorded_process_matches(psutil.Process(pid), record) is True):
            phase, since = record["phase"], record["since"]
    except (OSError, ValueError, TypeError, psutil.Error):
        pass
    elapsed = max(0, time.time() - since) if isinstance(since, int | float) and math.isfinite(since) else 0
    expected = STARTUP_EXPECTATIONS[phase]
    return {"phase": phase, "elapsed_seconds": round(elapsed, 1),
            "expected_seconds": expected, "delayed": elapsed >= expected}
