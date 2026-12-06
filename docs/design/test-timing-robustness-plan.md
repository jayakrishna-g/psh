# Test timing robustness plan

Status: **approved.** The shared helpers and all four Tier 1 fixes are done
(see "Done so far"). Tiers 2-4 and the ratchet are still open.

> **Note:** Daily Brief and its `tests/brief/` suite have since been removed
> from Desktop. Entries below that cite `test_daily_brief_*` or
> `DailyBriefService` are historical and no longer apply.

`make test` keeps failing on CI because of tests that only pass when the host is
fast. This plan lists the tests on `master` (at `7bc25c9f0`) that depend on wall-clock
timing. It ranks them by how often they fail and how much a fix costs, gives the
fix for each, and adds a shared helper and a ratchet so new ones don't creep in.

The `chat-reconnect.integration.test.mts` "second drop during resume" failure
is already fixed by `99cf58062` on the Turborepo MR branch (`fixture_barrier`
was calling a socket the test had just dropped), so it's not covered here.

## How the evidence was gathered

- **CI.** `make test` runs on Harness (`cairnly-dev-feat-*` pipelines), not GitLab
  jobs. GitLab only sees an external status, so `glab` can't fetch the logs. The CI
  evidence is the reported `test_daily_brief_service` failure, plus failures
  that earlier agent sessions saw and wrote down (`test_file_watcher` "fails on the
  untouched baseline under load", reported by two separate sessions).
- **Local loop.** Each suspect ran 5 times, through a small pytest plugin that
  parametrizes every test N times (`pytest-repeat` is not installed).
- **Under load.** The same runs again, with 36 busy-loop processes on this
  12-core host (3x oversubscribed, close to a busy shared CI container).
  `stress-ng` is not installed. For Node: 8 runs idle, 8 runs at 36 burners, and
  the desktop files 10 more runs at 60 burners.

| Test | Idle | 3x load | Seen in CI / earlier sessions |
|---|---|---|---|
| `brief/test_daily_brief_service.py::test_generation_timeout_is_terminal_when_agent_cleanup_hangs` | 0/50 | **8/15** | **yes** (the failure that started this) |
| `scheduler/test_app_scheduler.py::test_a_failing_loop_backs_off_instead_of_spinning` | **1/5** | **5/5** | |
| `harness/test_background_output.py::test_background_registry_caps_finished_shell_retention` | **1/5** | **4/5** | |
| `harness/test_background_output.py::test_finished_shell_history_is_bounded_too` | 0/5 | **4/5** | |
| `integration/test_file_watcher.py::test_watch_ignores_untracked_files` | 0/5 | **4/5** | yes (sessions) |
| `integration/test_file_watcher.py::test_subagent_profile_create_edit_delete_notifies` | 0/10 | **5/10** | yes (sessions) |
| `integration/test_file_watcher.py::test_mcp_sources_create_edit_delete_notify` | 0/20 | 1/20 | yes (sessions) |
| 26 other Python suspects (loop-stall bounds, scheduler sleeps, background-task count, execute-output stream, `cairnly_runtime` client, task listener, …) | 0 | 0 | |
| Node: `runtime-cli`, `socket-transport-e2e`, `runtime-supervision`, `toolchain-install-lock`, `ssh-terminal-lifecycle`, `brief-messages-api`, `handoff-service` | 0/8 | 0/8 (desktop 0/10 at 5x) | |

Passing under 3x load doesn't make a test safe. CI also starves I/O, and
runs groups side by side for many minutes. Those tests stay in the plan,
ranked by static risk and not by observed failures.

## Done so far

| Tier 1 test | Before (3x load) | After (20 runs, 3x load) | Fix |
|---|---|---|---|
| `test_generation_timeout_is_terminal_when_agent_cleanup_hangs` and its two siblings | 8/15 failed | 0/20 each | `DailyBriefService(generation_deadline=…)`; the test expires the real `asyncio.timeout` once the agent is running, and waits on the publisher's `failed()` |
| `test_a_failing_loop_backs_off_instead_of_spinning` | 5/5 failed | 0/20 | lower bounds on the gaps between retries; the third backoff is set to a minute, so "heard the stop" is a clear gap (`< budget(10)`) |
| `test_background_output` retention tests | 4/5 failed | 0/20 each | children stay alive until released one at a time (see below) |
| `test_file_watcher` startup and change waits | 4/5 and 5/10 failed | 0/20 per case (140 runs) | scaled 30 s hang guards via `event()` / `budget()`; "nothing fired" checks unchanged |

Two things turned up that the static sweep missed:

- **Hidden ordering in the background-output tests.** Waiting until the
  shells had exited still failed 5/40 under load. The backend retires
  finished shells to history *in the order they finish*, and the tests assumed
  that order matched the order they started. `_gated_shells()` now keeps each child alive until the test
  releases it, and releases them one at a time.
- **Inotify exhaustion breaks the watcher, not just its timing.** While this
  work ran, this host was at 128/128 inotify instances (55 held by Claude Code CLI
  processes). `WorkspaceWatchLoop` then fails with `Too many open files` on
  every retry, and never falls back to polling, so every watcher test times out
  however long it waits. The watcher proof above ran with
  `WATCHFILES_FORCE_POLLING=true`, which is slower to start and so a harder test
  of the startup waits. A product follow-up is still open: should the watcher fall back to
  polling when the native watcher can't be created?

Also in place:

- `tests/_deadlines.py` has `budget()`, `cli_timeout()`, `until()`, `until_sync()`
  and `event()`. `tests/runtime/_deadlines.py` re-exports them for existing imports.
- The scale now reaches the `runtime-shell` gate. Its wrapper used to drop every
  inherited `CAIRNLY_*` variable, the scale included. I did **not** turn the scale on for every suite,
  as first proposed. `test-suite-runner.mjs` also multiplies a suite's outer
  deadline by the scale, so doing that would triple every hang guard (30 → 90
  minutes). Instead, add the scale to a suite when it starts using the helpers.

## Why tests break: five patterns

1. **A tiny product timeout races real setup.** The test sets a 50 ms timeout
   and expects it to fire at one particular `await`, but the clock also covers
   SQLite or subprocess work that runs first. Waiting longer doesn't help,
   because the event the test waits for never happens.
2. **Sleep, then assert it happened.** `time.sleep(0.3)` followed by an
   assertion that child processes have exited, or that a thread committed.
3. **Upper bounds on elapsed time.** `assert stop_seconds < 1.0`,
   `elapsed < 0.5`, `returnedAfterMs < 100`.
4. **Unscaled helper deadlines.** At least seven local `_until` / `_wait_for` /
   `wait_until` copies, most with a literal 2-5 s deadline that ignores
   `CAIRNLY_TEST_TIMEOUT_SCALE`, and `wait_for(x, 5)` for watcher startup.
5. **Sleep, then assert nothing happened.** These can only false-pass, never
   flake. They're listed in Tier 4 as weak coverage.

A static count (AST, see "Regression guard") finds **574 unscaled
literal waits in 108 runtime test files**, plus 86 in `clients/llm-proxy`
and 11 in `sdk`. Most are harmless. The
tiers below are the ones that matter.

## Shared helpers to add (do this first)

*(Done; see "Done so far".)* Move `apps/runtime/tests/runtime/_deadlines.py` to
`apps/runtime/tests/_deadlines.py` and keep a re-export at the old path.
It already provides `budget()`. Add:

```python
async def until(condition, *, timeout: float = 5.0, interval: float = 0.01,
                message: str = "condition not met in time") -> None:
    """Poll ``condition`` (sync or async) until it is truthy; deadline is budget(timeout)."""

def until_sync(condition, *, timeout: float = 5.0, interval: float = 0.01,
               message: str = "condition not met in time") -> None:
    """The same for synchronous tests (subprocess/thread state)."""

async def event(ev: asyncio.Event, timeout: float = 10.0) -> None:
    """await ev.wait() with a generous, scaled hang guard: asyncio.wait_for(ev.wait(), budget(timeout))."""
```

These replace the copies in `scheduler/test_startup.py:46`,
`scheduler/test_app_scheduler.py:555`, `scheduled_tasks/test_scheduler_service.py:1765`,
`runtime/test_periodic_poke.py:24`, `harness/capabilities/test_background_tools.py:54`,
`harness/test_foreground_background.py:85` and the `for _ in range(100): sleep(0.01)` loops.
The point of `event()` is that a wait for something that *will* happen gets a
generous hang guard (10 s, scaled), never a "should be quick" deadline. Speed
is checked by tests written for it, not by every wait.

The services outside the runtime (`sdk`, `clients/*`) have their own
venvs. Copy the module (about 40 lines) into each package's `tests/` instead of
sharing it across packages.

The Node side already has `runtime-bindings/tests/helpers/deadlines.ts`
`budget()`. Add `until(check, { timeoutMs })` beside it, and use it from
`desktop/tests` too (nothing there uses `budget()` today).

CI plumbing: `run-ci-tests.mjs` and `runtime-test-suites.mjs` set
`CAIRNLY_TEST_TIMEOUT_SCALE` only for some groups (`python`, `api`, `storage`,
`reconnect*`, `process`, `installation`, `http:python`, `runtime-rest`). Because
the scale only *stretches* deadlines, set it for **every** suite whenever the
run is parallel, so the helpers work wherever they're used. One line in
`test-suite-runner.mjs`, with a matching update to
`scripts/tests/runtime-test-runner.test.mjs:383-396`.

## Ranked plan

Cost: **S** < 30 min, **M** about an hour or a small product seam, **L** larger.

### Tier 1: seen failing, fix first

**1. `brief/test_daily_brief_service.py:585` `test_generation_timeout_is_terminal_when_agent_cleanup_hangs`. Cost M. CI + 8/15 under load.**

*Why it fails.* `generation_timeout_seconds=0.05` feeds
`asyncio.timeout()` in `local_runtime/brief/service.py:166`, and that timeout wraps
all of `generate()`: the store reads and `_ensure_virtual_agent_chat`
(SQLite workspace and hidden-chat creation) come before `agent_factory()`. On a
loaded host that setup takes more than 50 ms. The logs under load show the generation failing
with `TimeoutError` after 50-527 ms, *before the agent exists*. So
`generation_started` never gets set, and `wait_for(generation_started.wait(), timeout=1)`
raises after 1 s. Raising the 1 s, or wrapping it in `budget()`, **would not fix
it**: the event never fires. The test only needs wall-clock time because it
uses a real 50 ms deadline to mean "the model call hangs".

*Fix.* Fire the deadline when the test decides, using the real
`asyncio.timeout` machinery:

- Product seam (small): `DailyBriefService.__init__` takes
  `generation_deadline: Callable[[], asyncio.Timeout] | None = None`, by
  default `lambda: asyncio.timeout(self._generation_timeout_seconds)`, and line 166 uses
  `async with self._generation_deadline():`. Production behaviour doesn't change.
- Test: pass a factory that returns `asyncio.timeout(None)` and keeps the
  `Timeout`. `await event(generation_started)` (scaled hang guard), then
  `deadline.reschedule(loop.time())` so the timeout fires *inside*
  `agent.generate()`, which is the scenario under test. Replace the
  `range(100)` polling with a publisher whose `failed()` sets an event
  (`_ReadyPublisher` already shows the shape). Then
  `await asyncio.wait_for(service.close(), budget(1))`. That bound is the real
  assertion here (shutdown doesn't hang on a stuck `close()`), so it stays, scaled.
- Same change for the sibling test at line 540
  `test_background_generation_times_out_and_releases_agent_resources`
  (0.2 s, same race; its own comment admits it). Line 286
  (`wait_for(start_generation(...), timeout=0.2)` around real SQLite writes) becomes `budget(…)`,
  or loses the deadline: `start_generation` returning quickly is a product
  property, and only needs checking where that's the point of the test.

Alternative without a product change: monkeypatch
`local_runtime.brief.service.asyncio` with a namespace whose `timeout` returns
the controllable `Timeout`. It's cheaper, but more brittle, so I'd prefer the seam.

**2. `scheduler/test_app_scheduler.py:2689` `test_a_failing_loop_backs_off_instead_of_spinning`. Cost S. 1/5 idle, 5/5 under load.**

*Why it fails.* It counts passes in a wall-clock window (`sleep(0.7)`, then
`1 <= seen <= 4`) and asserts `stop_seconds < 1.0`. Failures were `1.008`
and `1.026` s: shutdown is joining a thread that is mid-backoff.

*Fix.* Assert the gaps, not the timing: wait with `until(lambda: len(passes) >= 3)`,
then assert `passes[1]-passes[0] >= 0.2` and `passes[2]-passes[1] >= passes[1]-passes[0]`.
Those are lower bounds, so a slow host can't break them. For "still hears the stop",
set the backoff to a value the test can tell apart (60 s), wait for the first
pass, call `shutdown()`, and assert `stop_seconds < budget(5)`. That's far below
the 60 s it would take if it ignored the stop.

**3. `harness/test_background_output.py:177` and `:206` (finished-shell retention). Cost S. 1/5 idle, 4/5 under load.**

*Why it fails.* Four or five `python -c "time.sleep(0.1)"` children start, then
`time.sleep(0.3)`/`0.4`, then the test asserts they have all finished
(`len(backend._bg) == 2`, got 3 or 4). Starting the interpreter alone can
take longer than 0.3 s.

*Fix.* Replace the sleep with
`until_sync(lambda: all(not s.running for s in backend.list_background()))`,
or with the backend's own exit notification if it exposes one, then assert. Keep the
child's `sleep(0.1)`, or drop it, since the only thing that matters is that it exits.

**4. `integration/test_file_watcher.py` startup waits (`:38`, `:73`, `:101`, `:176`, `:218`). Cost S. 4/5 and 5/10 under load, also reported by two earlier sessions.**

*Why it fails.* `wait_for(fired.wait(), 5)` / `received.get(), 5` waits for the
watcher's *initial reconciliation*. Under load that takes more than 5 s, so the test fails
before it starts. When inotify instances run out (this host is often at
127/128), the watcher backend can also start more slowly.

*Fix.* Startup waits become `event(fired, 30)` (scaled hang guard). The
`sleep(0.2)` + drain at `:180`, `:188`, `:221`, `:228` becomes "drain until
quiet": wait for the debounce to settle, or match on the event's `kinds`. The
negative check at `:78` (`raises(TimeoutError): wait_for(fired, 1.5)`) stays
literal; it can only false-pass. `:111` (debounce must not fire during
0.1 s-spaced writes) can flake if the loop stalls more than 50 ms between writes.
Make the spacing come from the test (write, then wait for a "watcher saw it"
hook), or widen `debounce_ms` for that test to `budget(0.5)`.

### Tier 2: high static risk, cheap (not reproduced locally)

Same treatment for each: condition wait, or `budget()`. Elapsed-time upper bounds
become lower bounds or ratios.

| # | Location | Timing dependency | Fix | Cost |
|---|---|---|---|---|
| 5 | `harness/test_stall_watchdog.py:296-302` | `wait_for(...,1.2)` + `elapsed < 1.2` around a 0.2 s command timeout with a subprocess spawn | keep the property ("cleanup is bounded"): `elapsed < budget(1.2)`; the hang guard becomes `budget(10)` | S |
| 6 | `harness/test_stall_watchdog.py:344-348` | `sleep(0.8)`, then `"Password:" in stdout` | `until_sync(lambda: "Password:" in read().stdout)` | S |
| 7 | `persistence/test_message_store.py:1476-1484` | `assert stall < 0.1` loop jitter while a thread writes | compare against a baseline: measure the max stall with an idle thread in the same test, then assert `stall < baseline + 0.25` (scaled); or block the write on an `Event` and assert the loop finished N ticks while it was blocked | M |
| 8 | `filesystem/test_watch_isolation.py:62-68` | `max(gaps) < 0.5` while the native watcher starts | same tick-count approach as #7 | M |
| 9 | `scheduler/test_app_scheduler.py:2212` | `took < 2.0` for `shutdown()` with a 5 s grace | `took < budget(2.0)`, or set grace to 60 s and assert `< budget(5)` (clear separation) | S |
| 10 | `scheduler/test_app_scheduler.py:2407, 2426` | job `timeout=0.15/0.2` must fire after `record_started` (SQLite); then `sleep(0.9/1.0)` | same seam idea as #1 (start the job's timeout on an event), or `until()` on the attempt being recorded before the test checks the timeout | M |
| 11 | `chat/test_background_task_count.py:476-486, 561-569` | `asyncio.timeout(1)` around spawning a real bash and a poll cycle | `asyncio.timeout(budget(10))` | S |
| 12 | `runtime/test_daemon_network_e2e.py:149` | `elapsed < 6` on a real daemon (the next line already uses `budget`) | `budget(6)` | S |
| 13 | `scheduled_tasks/test_scheduler_service.py:1438, 1539, 1603, 1000` | sleep, then assert a recorded outcome or `>= 2` reminders | `_wait_for_runs` / `until()` | S |
| 14 | `harness/test_execute_output_stream.py:180-214` (and 9 sites of `sleep(0.05)`, then assert events, lines 124-363) | subprocess finishing, trailing emit task | `event()` / `until()` | S |
| 15 | `packages/cairnly-sdk/tests/test_stream_batching.py:107-112, 221-236` | 20 ms flush interval; `sleep(0.06)`, then exact batches; ratio of real sleeps | inject a clock or drive the flush timer by hand; the ratio test needs a fake clock | M |
| 16 | `clients/llm-proxy/domain/tests/test_local_client.py:30-35` | `asyncio.timeout(0.03)`, then `sleep(0.08)`, then `task.done()` | `await asyncio.wait_for(task, budget(5))` and assert it raised `TimeoutError` | S |
| 17 | `clients/llm-proxy/tests/test_completion_deadlines.py:426-439` and the `configure()` defaults at :22-25 | `total_timeout=0.06`, then `sleep(0.1)`; open-stream budget of 0.3 s | the file already has an injected clock (:188-230); use it in these cases too | M |
| 18 | `evals-platform/worker/tests/test_kafka_worker_base.py:231, 242, 267` | `time.sleep(0.3/0.5)`, then commit / buffer counts from a consumer thread | `until_sync()` | S |
| 19 | `clients/marketplace/tests/test_release_notes.py:513`, `packages/cairnly-sdk/tests/test_skill_archive.py:493`, `clients/api-gateway/tests/test_cairnly_auth_e2e.py:567` | upper bounds on elapsed time for CPU or I/O work | scale with `budget()`; where the test guards against catastrophic backtracking or a zip bomb, assert on bounded *work* (iterations, bytes read) instead of time | S each |
| 20 | `runtime-bindings/tests/node-runtime/runtime-cli.test.ts:212-219` | `returnedAfterMs < 100` ("invoke returns before the child exits") | make the order explicit: the child waits on stdin (or a file) before it prints; assert the promise is still pending when `invoke()` returns, then release the child | S |
| 21 | `tests/runtime-reconnect.integration.test.mts:210` (`waitFor(...,50_000)` against 45 s heartbeat detection), `:185` (`1_000`) | unscaled waits beside `budget()` ones | `budget(…)` | S |
| 22 | `tests/chat-reconnect.integration.test.mts` (all tests) | the per-test timeout `budget(15_000/20_000)` includes starting the Python fixture, which is allowed `budget(120_000)` | start the fixture once in `before()` (or a `t.before` per describe), outside the per-test timeout | M |
| 23 | `desktop/tests/e2e/fixtures/execute-handoff-electron.cjs:236` | `elapsed < 65000` against a real 60 s handoff | lower-bound check plus a scaled upper bound | S |
| 24 | `runtime-bindings/tests/streaming/socket-transport-e2e.test.ts:16, 89-104, 286, 323` | `TEST_ACK_TIMEOUT_MS=200` must be met by a real Socket.IO round trip; 600 ms "no churn" windows | scale the ACK timeout for the ACKed paths (`budget(200)`); keep the short timeout only in the cases that test the timeout itself | S |

### Tier 3: medium risk, batch as one sweep per directory

Mechanical: route through `until()` / `event()` / `budget()`.

- Runtime: `mcp/test_connections.py:386, 397` (sleep 0.5 after SIGKILL);
  `harness/test_foreground_background.py:606`; `harness/test_live_output.py:30-37`;
  `filesystem/test_watch_process.py:128-132`; `cairnly_runtime/test_client.py:517-521`;
  `chat/test_chat_agent_turn_notes.py:120-124`, `chat/test_run_turn_golden.py:211`,
  `chat/test_chat_agent_stop_behavior.py:150`; the `range(100)` polls in `brief/test_daily_brief_service.py`
  (300, 367, 407, 442); `brief/test_daily_brief_runtime_api.py:64, 79`;
  `storage_usage/test_storage.py:305, 327, 348`; `network/test_transport_e2e.py:65`;
  `gateway/test_health.py:227`; `runtime/test_stable_upgrade_e2e.py:110-115`;
  `scheduler/test_app_scheduler.py:979, 1142, 1160, 1635, 2444, 2794, 2822, 3613`;
  `workspace/test_workspace.py:491`.
- `clients/llm-proxy/tests`: `test_completion_admission.py:66`, `test_provider_cancel_cleanup.py:203, 220`,
  `test_llm_service.py:1338, 1343`, `test_completions_e2e.py:573`, `test_stream_queue_capacity.py:46`,
  `test_stream_lifecycle.py:180`, `test_upstream_connect.py:398-414`; `domain/tests/test_ownership.py:175-180`.
- `packages/cairnly-sdk/tests`: `test_mcp_pool.py:130-171`, `test_http_reuse.py:104`, `test_socketio_*` `wait_for(...,1)`.
- Node: `runtime-bindings/tests/helpers/child-close.ts:9` (5 s literal, shared);
  `node-runtime/status-monitor.test.ts:124-128` and `process-launcher.test.ts:61-67` (100x20 ms process-exit polls);
  `node-runtime/toolchain-install-lock.test.ts:177-220` (retry budget against slow tsx children);
  `node-runtime/runtime-supervision.test.ts:335-466` (`setTimeout(10)`, then assert a restart chain:
  use the existing `mock.timers`, or await the restart);
  `desktop/tests/ssh-terminal-lifecycle.test.mts:39-59` (`within(…, 300)` and 1 s polls);
  `desktop/tests/brief-messages-api.test.mts:67, 70, 146` (`setTimeout(10/5)`, then request counts);
  `desktop/tests/handoff-service.test.mts:260, 278`; `desktop/tests/orchestrator-runtime-lifecycle.test.cjs:642`;
  `desktop/tests/ssh-command-runner.test.mts:150-153`; the Electron e2e `wait` helpers
  (5-10 s literals in 27 files: one shared helper using `budget()`);
  `cli/tests/e2e-cli.test.ts:514`; `scripts/tests/runtime-test-process.test.mjs:28-38`.

### Tier 4: "nothing happened" checks (false-pass only)

These sleep for a while and then assert something did *not* happen. Load can't
make them fail; it can only make them pass when they shouldn't. Leave them
alone unless a test is being rewritten anyway. The better shape is to wait for a *positive*
marker that comes after the event that must not happen ("the next tick ran
and still no reload"). Examples: `harness/test_managed_shell.py:661, 687`,
`harness/test_foreground_background.py:395, 497, 519`, `runtime/test_periodic_poke.py:59`,
`scheduler/test_startup.py:60-181`, `integration/scenario.py:255-262`,
`skills/test_discovery_cache.py:209-211`, the `desktop/tests/e2e` "sleep, then assert quiet"
checks (`space-memory.test.mts:63, 69`, `space-health.test.mts:129`, `chat-recovery.test.mts:280`).

## Regression guard: a timing ratchet

Same style as `desktop/tests/source-text-ratchet.test.mts`: count per file, and the
counts can only go down.

- **Python:** `apps/runtime/tests/test_timing_ratchet.py` parses
  every `test_*.py` under the runtime tests (and, via a parameter, each package's
  `tests/`) with `ast`, and counts calls that wait on an **unscaled numeric
  literal**: `asyncio.sleep(n>0)`, `time.sleep(n>0)`, `wait_for(x, n)` /
  `timeout=n`, `asyncio.timeout(n)`, `.wait(timeout=n)`, `.join(timeout=n)`.
  It compares the counts to `timing-ratchet.json`. A literal wrapped in
  `budget(…)`, or a wait through `until()`/`event()`, doesn't count. Adding a wait fails with
  "use tests/_deadlines.py"; removing one fails with the new number to write
  into the baseline. A prototype counts 574 across 108 runtime files today.
- **Node:** extend the existing TypeScript-AST walker in the same way for
  `setTimeout`/`delay`/`sleep` with literal ms of 50 or more that are followed by an assertion in the
  same block, and for `{ timeout: <literal> }` not passed through `budget()`.
- This is a lint over *test* files, not an assertion on product source, so it
  fits the `AGENTS.md` rule. Every behaviour fix above still drives the real code.
- Add the load-loop method as a script for anyone deflaking a test:
  `node scripts/stress-test.mjs --repeat=20 --load=3x <pytest node id | node test file>`.
  It runs the plugin described above next to busy-loop processes. CI doesn't run it.

## Order of work

1. ~~Helpers (`until`, `until_sync`, `event`), scale for `runtime-shell`.~~ Done.
2. ~~Tier 1, items 1-4, each proven with 20 runs under 3x load.~~ Done.
3. The ratchet, with its baseline taken *after* step 2. **S-M**
4. Tier 2, grouped by directory. **M**
5. Tier 3 sweeps, opportunistically, by whoever touches the directory; the ratchet lowers the baseline as they go. **L total, spread out**

## Reproducing

```sh
cd apps/runtime && uv sync
# Repeat-N plugin (pytest_generate_tests parametrize over range(REPEAT)) on PYTHONPATH,
# plus N busy-loop processes for load:
REPEAT=15 python -m pytest -p repeatplug \
  tests/brief/test_daily_brief_service.py -k timeout
```
