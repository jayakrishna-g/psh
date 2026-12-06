# Harbor Benchmark Runbook

Run these commands from the Cairnly repo root. They assume Docker is running, Cairnly
is logged in locally, and Harbor is cloned at `/private/tmp/harbor`.

Clone Harbor if needed:

```bash
git clone --depth 1 https://github.com/harbor-framework/harbor /private/tmp/harbor
```

## Setup

Use a Cairnly API key (`cairnly_sk_...`, created on the web client's API Keys page)
for local benchmark automation.

```bash
export REPO="$(pwd)"
export CAIRNLY_API_KEY="cairnly_sk_..."
export CAIRNLY_LLM_ID="${CAIRNLY_LLM_ID:-kimi-k2.6}"
export CAIRNLY_HARBOR_AUTO_APPROVE=1
export PYTHONPATH="$REPO/apps/runtime:$REPO/sdk${PYTHONPATH:+:$PYTHONPATH}"
```

Install Harbor into the runtime `uv` cache once if it is not already cached:

```bash
cd "$REPO/apps/runtime"
uv run --no-sync --with harbor harbor --version
```

Use `--offline --no-sync --with harbor` for benchmark runs to avoid changing
`uv.lock`.

`CAIRNLY_HARBOR_AUTO_APPROVE` defaults to enabled. Keep it enabled for benchmark
automation so runtime tool approvals can resume without an interactive UI.

Harbor owns benchmark task and agent timeouts. The Cairnly Harbor adapter does not
set an SDK prompt timeout by default; only pass `--ak prompt_timeout_seconds=...`
for targeted debugging.

## Smoke Run

```bash
cd "$REPO/apps/runtime"

uv run --offline --no-sync --with harbor harbor run \
  --path /private/tmp/harbor/examples/tasks/hello-multi-step-simple \
  --agent cairnly_runtime.harbor:CairnlyHarborAgent \
  --model "$CAIRNLY_LLM_ID" \
  --jobs-dir /private/tmp/cairnly-harbor-bench-jobs \
  --job-name "cairnly-harbor-smoke-$(date +%Y%m%d-%H%M%S)" \
  --n-concurrent 1 \
  --timeout-multiplier 3 \
  --yes
```

Expected result: one completed trial with reward `1.0`.

## SWE-Bench Smoke

This runs one SWE-Bench Verified task instead of the full dataset.

```bash
cd "$REPO/apps/runtime"

uv run --offline --no-sync --with harbor harbor run \
  --registry-path /private/tmp/harbor/registry.json \
  --dataset swebench-verified@1.0 \
  --include-task-name psf__requests-1142 \
  --n-tasks 1 \
  --agent cairnly_runtime.harbor:CairnlyHarborAgent \
  --model "$CAIRNLY_LLM_ID" \
  --jobs-dir /private/tmp/cairnly-harbor-swebench-jobs \
  --job-name "cairnly-swebench-requests-1142-$(date +%Y%m%d-%H%M%S)" \
  --n-concurrent 1 \
  --yes
```

Expected result: one completed trial with reward `1.0`.

## Inspect A Run

Set `JOB_DIR` to the run directory printed by Harbor:

```bash
export JOB_DIR=/private/tmp/cairnly-harbor-swebench-jobs/cairnly-swebench-requests-1142-YYYYMMDD-HHMMSS
```

```bash
python3 -c 'import json, os
from pathlib import Path
job = Path(os.environ["JOB_DIR"])
summary = json.loads((job / "result.json").read_text())
trial = json.loads(next(job.glob("*/result.json")).read_text())
stats = summary.get("stats", {})
agent = trial.get("agent_result") or {}
verifier = trial.get("verifier_result") or {}
metadata = ((agent.get("metadata") or {}).get("cairnly_runtime") or {})
print("completed", stats.get("n_completed_trials"))
print("errors", stats.get("n_errored_trials"))
print("reward", (verifier.get("rewards") or {}).get("reward"))
print("input_tokens", stats.get("n_input_tokens"))
print("output_tokens", stats.get("n_output_tokens"))
print("chat_id", metadata.get("chat_id"))'
```

Do not share files under `agent/cairnly-runtime-data/auth-store/` in Harbor job
artifacts.
