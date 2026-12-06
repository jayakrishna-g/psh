---
name: test-workflow
description: Run this repo's local test suites and native Windows Runtime tests over SSH, compare failure sets against matching baselines, and report platform-specific coverage. Use when asked to run tests, verify changes before a PR, check regressions, or capture and compare test baselines.
---

# Test workflow (baseline-diff verification)

Several suites in this repo have **pre-existing failures on master** (the
runtime harness suite alone: ~156). Pass/fail counts are therefore meaningless
as a regression signal — the question is always *which* tests fail, versus a
baseline captured on clean master. This skill mechanizes that.

## Quick start

```bash
S=.cairnly/skills/test-workflow/scripts/check_tests.py

# 1. On a CLEAN tree at origin/master (or right after rebasing onto it):
python3 $S runtime --update-baseline

# 2. After your change:
python3 $S runtime            # exit 0 = no new failures; 1 = regressions listed
```

Baselines are per-branch, stored under git-ignored
`.generated/test-baselines/<target>@<branch>.txt`. Re-capture
after every rebase onto master — the inherited baseline moves.

## Local baseline-helper targets

| Target | Suite | Runner | Typical time |
| --- | --- | --- | --- |
| `runtime` | `apps/runtime/tests/` | venv pytest | **minutes — run in background** |
| `desktop` | `apps/desktop/tests/*.test.{cjs,mts}` | node --test (tsx) | ~1–3 min |
| `bindings` | `runtime-bindings/tests/*/*.test.ts` | node --test (tsx) | ~1 min |
| `all` | the three above | | background only |

Scoped runs (single file/dir) pass paths after `--`; they **replace** the
default scope, never append:

```bash
python3 $S runtime -- tests/harness/test_child_env.py
```

A scoped run must not be used to capture a baseline you later compare
full-suite runs against — capture and compare at the same scope.

## Native Windows Runtime tests

For changes involving Windows process spawning, paths, daemon ownership,
installation, startup or reconnect, include native Windows validation alongside
the affected local tests. Use the separate root `make ci-test-win` target to
delegate the existing Runtime test runner over SSH. `check_tests.py all` and
root `make test` do not automatically contact a Windows worker.

Read [Windows CI setup](../../../docs/flows/desktop-runtime/windows-ci.md)
for prerequisites and the full configuration. Use a configured, authorized
Windows worker; keep its address and SSH credentials in environment/CI settings,
not in this skill. The coordinator needs Node 22+, Git and SSH/SCP; the worker
needs PowerShell, tar, Node 22+ with npm, Git and uv. SSH authentication must
work without prompts, with the worker's verified host key in `known_hosts`.

From the repository root, with `CAIRNLY_CI_WINDOWS_TARGET` and optional
`CAIRNLY_CI_WINDOWS_IDENTITY` configured:

```bash
# Exact committed revision; uncommitted source changes are not uploaded.
export HARNESS_GIT_CHECKOUT_SHA="$(git rev-parse HEAD)"

# All existing Runtime runner groups; four workers by default.
make ci-test-win

# Focused lifecycle/installation validation instead of the full selection.
CAIRNLY_CI_WINDOWS_GROUPS=runner,python,process,installation,reconnect,reconnect-stall make ci-test-win
```

Choose one command matching the requested scope. The worker verifies the source
archive, installs locked dependencies and builds shared packages in a unique
temporary checkout. Stateful lifecycle groups remain serial. Keep installed
user daemons and real data outside the fixtures. Successful checkouts are
removed after reports are retrieved; failed/interrupted ones are retained.

Inspect `coordinator-summary.json`, `worker-summary.json`, group summaries,
JUnit XML and logs under `artifacts/test-results/windows/<run-id>`
(or `CAIRNLY_CI_WINDOWS_REPORT_DIR`). Report the tested SHA, OS/architecture,
selected groups, failures and skips. A focused selection is not the full
`all` selection. Native Electron/UI, external SSH acceptance and packaged
installer/auto-update coverage are separate; do not infer them from this gate.

Windows CI returns failure when tests/setup fail or reports are missing; it
does not apply the local helper's baseline suppression. To establish whether
a failure is inherited, compare failure IDs against the same groups on clean
master using the same Windows worker/toolchain, and retain both runs' reports.
Do not reuse the local helper's branch-only baseline files across operating
systems or treat an unavailable Windows worker as a passed check.

## Local baseline-helper exit codes

- `0` — no new failures vs baseline (fixed tests are reported as info)
- `1` — regressions; every new failure is listed by test ID
- `2` — **results not trustworthy**: preflight failure or runner crash
  (interrupted/usage/internal error). A crashed runner is never reported as
  clean; if you see exit 2, fix the environment before believing any result.

## Preflight: what it catches before wasting a long run

- **`cairnly-sdk` shadow copy** — the runtime venv must resolve `cairnly_sdk` from the
  repo's `sdk/` (editable path dependency). After dependency churn a stale
  plain copy in `site-packages` can shadow it; the symptom appears much later
  as a `TypeError` naming an SDK class at startup. Preflight detects it,
  prints the exact `rm -rf` fix, and refuses to run tests. `uv sync` does NOT
  fix it.
- Missing runtime venv (`uv sync` hint).

## Known repo conditions (not your regressions)

- **Duplicate test-module basenames**: `tests/filesystem/test_http_router.py`
  and `tests/workspace_templates/test_http_router.py` collide during full-`tests/`
  collection (no `__init__.py`; pytest imports both as `test_http_router`).
  The script runs pytest with `--continue-on-collection-errors` and reports
  collection errors separately — the affected file does not run until the
  collision is fixed upstream.
- The full runtime suite exceeds a 240s foreground shell — always background it.

## How this fits the other skills

- `pr-workflow`'s template requires a ticked *"No new failures vs master
  baseline"* — `check_tests.py` exit 0 on the affected targets is the evidence
  that earns the tick. Quote the delta line (`NEW 0 | fixed N`) in the PR's
  Testing section.
- `issue-workflow` uses the same tool in the other direction: the reproducing test
  must FAIL before the fix and pass after, with the rest of the set unmoved.
- Node-side changes: run `desktop`/`bindings` targets; Python-side:
  `runtime`. When in doubt, `all` in the background.
