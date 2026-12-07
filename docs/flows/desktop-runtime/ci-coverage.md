# Installation and runtime CI coverage

Root `pnpm test:ci` (or `pnpm test:ci`) runs one script, `scripts/run-ci-tests.mjs`,
which defines every desktop CI suite: the desktop, bindings, CLI and VS Code
gates, the `packages/sdk` tests and the Runtime groups of `scripts/run-runtime-tests.mjs`. Tests are separate from release
build commands. The desktop `test-*` targets run subsets of the same script
with `--only` (for example `--only=http` runs `http:python` and `http:node`), so a
suite and its file list are defined in one place. `pnpm test:runtime-startup`
still runs the Runtime groups alone through `run-runtime-tests.mjs`, which the
native Windows worker also uses.

The script installs dependencies once, before any suite and in parallel:

- `pnpm install --frozen-lockfile --ignore-scripts`, then Electron's install
  script, then the runtime-bindings build.
- Suites that exercise Redis require `redis-server` 6.2+. Setup (`scripts/install-ci-redis.sh`) reuses an installed binary that
  is new enough; on Linux x86_64 it otherwise takes the Redis 6.2 binary from
  redislite's manylinux wheel via `uv` and the configured PyPI index into `.generated/ci-redis`, with no apt or
  distro mirror. The suite finds it through `PSH_TEST_REDIS_SERVER`. Tests
  start disposable loopback instances; they do not use shared Redis.
  `PSH_TEST_REQUIRE_REDIS=1` makes a missing binary fail this target,
  including with `--skip-setup`, instead of silently skipping.
- One Python environment: the Runtime (`apps/runtime`), whose editable
  `psh-sdk` dependency also runs the `packages/sdk` tests. Hosted-service
  suites live with the services. `uv sync --frozen` downloads from the
  absolute URLs in `uv.lock`, not from a configured index.

After changing `apps/runtime/uv.lock`, regenerate the
four `packages/runtime-bindings/scripts/runtime-bootstrap/runtime-constraints*.txt`
files using the `uv export` command in each file's header. CI also checks those
packaged pins against the Runtime lock; source tests alone do not cover the
dependency set installed into a packaged Runtime.

Network steps retry three times. Each setup attempt has a 20-minute guard, except
the pinned Playwright browser download, which allows 45 minutes for slow CDN
transfers. A failed setup step marks only the suites that
need it as failed; the rest still run. A full run, or `--setup`, installs the npm
tree; an `--only` run syncs just the Python environments its suites need, and
`--skip-setup` installs nothing. `--list` prints the setup steps and suites.
Reports, setup logs and `ci-summary.json` go to
`artifacts/test-results/ci/`.

Every desktop unit test (`desktop/tests/*.test.cjs` and `*.test.mts`), every
Runtime test file (`runtime/tests/**/test_*.py`) and every release-tooling test
(`scripts/tests/*.test.mjs`) runs in CI. Whatever the named suites leave out
falls to four catch-alls:

- `desktop-unit:cjs` and `desktop-unit:mts` run the rest of `desktop/tests` the
  way `npm test` does (`.cjs` as is, `.mts` through `tsx`, no Electron stub).
- `runtime-rest` runs the rest of `runtime/tests` with the API group's xdist,
  isolation and 10-minute guard, stretched by the timeout scale.
- `scripts-rest` runs the `scripts/tests` files the `runner` and `artifacts`
  groups do not name, `release.test.mjs` among them, with plain `node --test`.

A suite claims a file by naming it or a directory above it; `runtime-shell`'s
wrapper names its own files. So a new test file needs no CI change, and
`--only=desktop-unit`, `--only=runtime-rest` or `--only=scripts-rest` reruns
them. Electron e2e tests under `desktop/tests/e2e/` need a built app and keep
their own targets. `scripts/tests/run-ci-tests.test.mjs` fails if any test file
is left out, or if a catch-all repeats a file another suite runs.

Desktop tests that read a product source file as text and match patterns in it
(class names, markup, call order) are on a ratchet:
`desktop/tests/source-text-ratchet.test.mts` counts such assertions per test
file, using the TypeScript AST, and the counts must equal
`desktop/tests/source-text-ratchet.json`. Product source-only checks have been
removed. Five counted assertions remain on generated or staged packaging
artifacts; those exercise the payload builder and are kept. Mixed tests retain
their behavior assertions. Rendered output, function results and IPC effects
remain the boundaries to test; new assertions on product source text fail the
gate.

The `typecheck:*` suites run `tsc --noEmit` on the TypeScript packages whose
types are clean: `runtime-bindings` (its `tsconfig.test.json`, which covers
`src` and `tests`, since `tsx` strips types and `npm test` never checks them),
`cli` and `vscode-extension`. They are defined in
`run-ci-tests.mjs` but left out of a full run: CI runs them in a `typecheck`
task of their own, beside `lint` and `tests`,
through `pnpm test:ci --setup --only=typecheck` (`--setup --only=typecheck`). A
type error fails that task, and the image builds wait on it as they do on
`tests`. The last three import runtime-bindings' built
declarations, which the `node:build` setup step produces. `desktop` is not gated
yet: its renderer has known type errors, and its route types come from
`routeTree.gen.ts`, which only `electron-vite build` generates. Locally,
`pnpm test:ci --only=typecheck` (also part of root `pnpm test:ci --only=typecheck`) builds
runtime-bindings and runs the same suites.

`pnpm lint` (`turbo run lint`) runs ESLint over every workspace. Errors that
predate the gate are suppressed, so only new ones fail: they are counted per
file and rule in `eslint-suppressions.json` (ESLint's bulk suppressions). The
one root `eslint.config.mjs` covers apps/desktop, apps/cli,
apps/vscode-extension, packages/runtime-bindings and the repo's scripts and
tests.

The suppressions are counts per file and rule, not lines:

- A file whose errors for a rule grow past its count fails.
- A suppression whose errors are gone also fails the run (exit 2, "suppressions
  left that do not occur anymore"). So fixing a suppressed error and running
  `npm run lint -- --prune-suppressions` go in the same change, which lowers
  the count.
- What a count cannot see is a swap: fixing one suppressed error while adding a
  new one of the same rule in the same file keeps the count, and lint passes.
  Review catches that, not the gate.

For a separate native Windows job delegated over SSH, use root `pnpm test:windows`.
See [Windows CI setup and report collection](windows-ci.md).

The shared runner defaults to four workers per eligible suite. Python API,
storage, events and SDK event suites use the development dependency
`pytest-xdist` with `--dist=loadfile`, keeping a file's fixtures in one worker.
Before test collection, each worker receives its own home, Runtime, data and log
paths under the suite's temporary directory. Worker crashes fail the suite
without automatically restarting the worker.

Isolated test processes select `CAIO_IMPL=thread`. FileTreeStore still exercises
its real asynchronous file API, but short-lived test event loops do not consume
the shared Linux host's native AIO allocation quota. Production Runtime defaults
are unchanged.

The daemon lifecycle group (`python`) spreads individual cases over the same
workers with `--dist=worksteal`: each case owns its temporary data and Runtime
tree, and two files hold most of its time, so file scheduling would leave them
serial. Every lifecycle deadline goes through `tests/_deadlines.py` (Python) or
`runtime-bindings/tests/helpers/deadlines.ts` (Node e2e and the Python server
fixture); parallel runs set `PSH_TEST_TIMEOUT_SCALE=3` so competing daemon cold
starts stretch the waits instead of failing them. Client and product timeouts a
test exercises stay fixed. A passing case still returns as soon
as its condition holds. An explicit `PSH_TEST_TIMEOUT_SCALE` (1–10) always wins.
The scale also reaches the `runtime-shell` gate, whose wrapper otherwise drops
inherited `PSH_*` settings.

Python tests wait for the thing itself instead of sleeping: `tests/_deadlines.py`
provides `until()` / `until_sync()` (poll a condition) and `event()` (await an
`asyncio.Event`), each bounded by a scaled hang guard. A product timeout a test
means to trip fires where the test decides (for example, a service accepts an
injected deadline the test expires), never on a short
real deadline that also covers setup. See
[the timing robustness plan](../../design/test-timing-robustness-plan.md).

Node suites use the built-in `--test-concurrency` limit. Actual SSH transport,
real CLI process, installation, reconnect, Space Assistant/Manager, automatic approval
and native Electron suites remain
serial inside their group.

Groups run concurrently under a shared CPU budget (`--jobs`, default the
machine's available parallelism). A group costs its worker count, or one when
serial. The long serial groups start first (`python`, `reconnect`,
`reconnect-stall`, `process`, `installation`) and short groups back-fill around
them. The real five-minute upstream stall is its own `reconnect-stall` group
(selected by test name), so it overlaps the rest of reconnect. While groups run
concurrently, each group's complete log prints when it finishes, with a
`Runtime CI: running …` heartbeat every minute.

```sh
# Default: four workers per eligible suite, groups within the machine's CPUs.
pnpm test:ci
# Override the shared runner's worker count from root CI (1–32).
RUNTIME_TEST_WORKERS=2 pnpm test:ci
# Cap the CPUs shared by concurrent groups (1–64); 1 runs one group at a time.
RUNTIME_TEST_JOBS=4 pnpm test:ci
# Diagnose an eligible suite without parallel execution.
node scripts/run-runtime-tests.mjs --group=api --workers=1 --jobs=1
```

`--workers` takes precedence over `RUNTIME_TEST_WORKERS` and `--jobs` over
`RUNTIME_TEST_JOBS`; invalid values fail before launching tests. Use `--list` to inspect the resulting commands. Parallel
Python runs retain verbose worker/test names and merged JUnit output. The runner
contracts execute real workers to check overlapping execution, store isolation
before collection, failure reporting, serial exclusions and worker overrides.

The runner prints each test and writes logs, JUnit XML and a suite exit summary
to `artifacts/test-results/runtime/`. Configure the CI job to
retain that directory, including on failures. Failed suites return nonzero;
other suites still run so one failure does not hide the remaining results.

Run one group with `node scripts/run-runtime-tests.mjs --group=bindings` (or `python`, `api`, `storage`, `events`, `auto-mode`, `manager`, `sdk-events`, `streaming`, `reconnect`, `reconnect-stall`, `installation`, `artifacts`, `ssh`, `process`, `desktop`, `runner`). `--list` prints the exact
commands without running them. `--report-dir=<path>` selects an evidence folder.
Each group receives private Runtime data/install/log directories, with inherited
Runtime launcher and transport settings removed. Never point tests at an installed
user Runtime. A failed group retains its isolated root for diagnosis. The runner
also removes ambient `DB_PATH`, `AUTH_PATH`, `LOCK_PATH` and user-scope overrides. The Python
and SSH groups plus the Manager group have a 30-minute outer deadline; reconnect has 15 minutes because
it exercises native heartbeat expiry; other groups, including the five-minute
`reconnect-stall`, have 10 minutes. Groups that receive `PSH_TEST_TIMEOUT_SCALE`
(`python`, `api`, `storage`, `reconnect`, `reconnect-stall`, `process`, `installation`)
multiply their outer deadline by it, like their own waits. The suites `run-ci-tests.mjs` defines itself, the former
make targets that ran with no limit on master, get 30 minutes. Any pytest test
still running after 5 minutes dumps every thread's stack into its suite's log
(`faulthandler_timeout`, passed through `PYTEST_ADDOPTS` to every pytest a
suite starts). The test keeps running, so a suite killed at its deadline shows
where each stuck test was waiting. Timeout and
cancellation terminate the test process tree and fail the gate. Test fixtures
remain responsible for stopping independently detached daemons before cleanup.

The `manager` group selects every test under `runtime/tests/manager`, multi-turn
image-history tests, and the Git repository, source-control, worktree, catalog
and metadata regressions it owns. Shared FTS and transcript-limit tests run once
in the independent `retrieval` group.
It runs serially because approval and model fixtures share process state. It is
included by root `pnpm test:ci` and the native Windows runner's default `all`
selection. Reports include the actual invoked interpreter, working directory and
arguments. Native Space Assistant UI acceptance remains a separate Desktop script;
the Python group does not prove renderer, packaged installer or live provider
behavior.

The `auto-mode` group also checks unanswered approvals and the standard
capability builder, including the web-fetch injection-probe wrapper. The
Desktop group includes assignment loading states, calendar markers and model
icons. The separate `test-runtime-chat-admission` target covers committed
prompt suggestions against real ownership and persistence fixtures.

The `runner` group verifies nonzero exits, missing interpreters, cancellation,
timeouts, child cleanup, environment isolation and CI test selection. Plain-Node
Desktop tests preload Electron's unavailable-API behavior without requiring its
native executable. To run the real Electron tests instead:

```sh
PSH_RUN_STARTUP_E2E=1 node scripts/run-runtime-tests.mjs --group=desktop
```

This bypasses the Node fallback, enables all five native tests and stores their
evidence under the report directory. It needs the pinned Electron binary and,
on headless Linux, a display server and Electron system libraries. Windows
onboarding still needs a native launcher fixture; its three cases currently skip.

Legacy-package tests require explicit `PSH_TEST_LEGACY_PACKAGE` and/or
`PSH_TEST_PRELEASE_PYTHON` fixture paths. The runner preserves these inputs,
rejects missing paths, and continues to isolate the data they use. Without those
fixtures, six installed-release cases are reported as skips. Modeled legacy
upgrade tests still run by default.

When the legacy package has native dependencies for another Python ABI, also
set `PSH_TEST_LEGACY_PYTHON` to that release's interpreter. Only the legacy
commands use it; the replacement daemon runs the current checkout. An old
package directory alone assumes its dependencies work with the test runner's
Python. The legacy fixtures set `PYTHONDONTWRITEBYTECODE=1` so they do not write
bytecode into the installed packages.

The `ssh` group collects four real OpenSSH acceptance cases by default and
reports skips unless `PSH_RUN_SSH_E2E=1`. To run them, supply an approved test host,
identity and remote interpreter as described in
[SSH acceptance fixtures](../../../apps/runtime/tests/ssh/README.md).
The runner validates the required fixture inputs before connecting and forwards
only those explicit SSH fixture settings. It never discovers an installed user's
credentials or implicitly selects a host. This group exercises Runtime CLI over
SSH; the separate native Electron SSH acceptance test still requires its own run.
An optional `PSH_SSH_E2E_PORT` supports a dedicated test server. Six port
validation and transport-construction cases run in the Python group without
connecting to any host. Without an explicit port, CLI tests retain SSH config
alias behavior; the native Desktop fixture defaults to port 22.

The existing browser-login/restart smoke can target a built Runtime artifact
without executing tests inside the build:

```sh
PSH_TEST_RUNTIME_BINARY=/absolute/path/to/runtime pnpm test:ci --setup --only=runtime-auth
```

The project currently reports externally triggered GitLab pipelines and has no
repository CI job definition. Its supplied `pnpm test:ci` command picks up this
runner automatically; report retention and native job scheduling must be
configured in that external job.

For a GitLab CI job running root `pnpm test:ci`, the artifact section is:

```yaml
artifacts:
  when: always
  paths:
    - artifacts/test-results/runtime/
  reports:
    junit: artifacts/test-results/runtime/*.xml
```

Use the current run's directory, not a glob across historical evidence folders,
which can duplicate test identities. GitLab requires the job command itself to
exit nonzero on failures; uploading JUnit does not set job status. See
[GitLab unit test reports](https://docs.gitlab.com/ci/testing/unit_test_reports/).
The generated Node reports use test cases directly under `testsuites`, which
the upstream GitLab parser accepts; all eight groups in the latest macOS run were checked for
duplicate `(classname, name)` identities and none were found. Artifact ingestion
on this project's actual CI job remains unverified.

## Required behavior matrix

| Boundary | Gate / owning tests | Behaviors |
| --- | --- | --- |
| Managed tools | bindings: toolchain and toolchain-e2e | All five tools, first install, unchanged reuse, optional subsets, damaged commands, lost aliases/inventory, invalid archives, wrong manifest identity, truncated/idle downloads, cancellation, auth failures, disk/permission errors, failed upgrade preservation, successful retry, alternate command candidates |
| Packaged image and downloads | bindings: runtime-binary, download, packaged-startup, runtime-lifecycle-e2e | Artifact identity/hash, cold/warm image, extraction failure/restore, missing binary, existing-image handling |
| Release artifact contracts | artifacts: ci-desktop-artifacts, desktop-runtime-artifacts, release-electron-mirror, runtime-smoke | Complete platform manifests, channel identity, required packaged binaries, immutable artifact verification, upload retries, public/download URL separation, mirror defaults and isolated smoke environment |
| Installer orchestration | bindings: ensure-runtime, lazy-dependencies, toolchain-install-lock | Bundled pins, delayed optional dependencies, retry, runtime availability during background installs, malformed/unreadable lock records, contention, process death, concurrent stale recovery, interrupted recovery, owner-write failure and resumed publishers |
| Environment and paths | bindings + desktop runtime-home/launch-env + Python settings | Channel and custom roots, preserved user PATH, runtime identity isolation, legacy path migration |
| Lifecycle controller | Python CLI / ownership / process identity | Ensure, start, restart, stop, status/watch, remote-up, PID reuse, stale records, mismatched scope, inaccessible owners |
| Real lifecycle | process: runtime-cli-process-e2e | Unmodified Node adapter through uv/Python to serving daemon, reuse, authenticated APIs, persistent chat, restart/token rotation, crash recovery, stop/ensure ordering, reload |
| Installation user flows | installation: runtime-installation-userflows-e2e | Empty storage, actual historical schemas 0001/0002/0003, active-daemon reinstall, stop before repair, production Alembic migration, workspace registration/read/list, chat creation/rename/read/delete, JSONL preservation, auth rotation, Socket.IO join and background-task snapshot before and after restart |
| Recovery and upgrade | Python real-daemon and migration tests | Concurrent starts, stuck shutdown, legacy upgrades, missing descriptors, stable/beta isolation, migration repair/preservation |
| Durable storage | storage: remaining tests/persistence files | Database adoption and rebuild, atomic replacement, crash recovery, torn JSONL tails, auth/chat/message/queue/plan/stream stores |
| Space Assistant lifecycle | manager: all tests/manager plus owning Git regressions (serial, 30 minutes) | Owned/foreign catalog boundaries, actual model-to-tool calls and approval fallback, real Git creation/inspection, safe configured-program suppression, complete local checkout, settings/branch identity, dirty/ignored preservation, recoverable chat/project archive and restore, action receipts and history, skipped nested working-copy status, bounded identity reads and missing-object failure |
| Startup observation and rebuild errors | Python CLI | Busy operation locks, single and watched readiness outcomes, terminal diagnostic preservation, invalid or unreadable rebuild requests, denied migration locks and rebuild service failures |
| Runtime API | api: remaining tests/runtime files | Health/version/variant compatibility, shutdown exemption, workspace disposal and turn drain, chat recovery authorization, catalog capabilities, structured errors, disabled telemetry, provider store concurrency, pricing, provider error redaction, stream sessions |
| Domain APIs | api: domain suites and recursively discovered router/HTTP/API tests | Workspace templates, filesystem, customization, MR Hub, marketplace, profile, skills, MCP, Scratchpad, memory/plan/todo routes; auth remains in python and networking in root test-http |
| Socket and event contracts | events, sdk-events, streaming | Runtime event bus and domain events, chat lifecycle and stream subscribers, event schemas, SDK Socket.IO admission/stream locking/session snapshots/translators, client acknowledgement/reconnect and real loopback Socket.IO transport |
| Real reconnect user flows | reconnect: chat-reconnect and runtime-reconnect | Both client managers against Python sockets and the real Runtime with a scripted model: lost acknowledgements, deduplicated retry, offline completion, auth/version rejection, crash/restart, stop/cancel, heartbeat blackholes and subsequent prompts |
| Auth | Python auth | Browser callback, staged credentials, refresh/logout races, durable credential writes |
| Desktop and SSH orchestration | desktop | Startup progress, retry messages, onboarding/login navigation, SSH connect/disconnect/retry, tunnel lifecycle, auth prompting, updater shutdown |
| SSH installer contracts | desktop: remote-bootstrap | Cached-artifact identity, direct-download/SSH-copy fallback, checksum/size validation, atomic staging/activation, bootstrap protocol repair and scoped launcher commands |
| Real SSH transport | ssh: test_transport_e2e (explicit fixture opt-in) | Auth stdin, status watch, concurrent upgrade, foreground/detached/reload serving, restart, disconnect, confirmed rebuild and chat recovery |

Bindings selection discovers every `tests/node-runtime/*.test.ts` automatically.
The real-process suite is separated so its required opt-in is explicitly enabled
by the CI gate rather than silently skipped. Every `tests/runtime/test_*.py` file
is selected exactly once across the lifecycle, API and existing root HTTP gates;
a runner regression checks this contract. Every `tests/persistence/test_*.py`
file is likewise selected exactly once across the lifecycle and storage groups,
with its own selection regression. This adds 165 existing persistence cases that
were missing from root CI. The `api` group discovers remaining
Runtime contracts automatically. Its main API file blocks real HTTP transports and
uses a temporary OS-home lookup; FastAPI's in-process transport and explicit mock
provider transports still run. It neither scans installed user skills nor relies
on live service discovery. The 53-case audit took 104 seconds before this isolation
and 16 seconds afterward on the same Mac.

The `artifacts` group selects existing packaging and manifest tests that were
previously absent from root CI. Their filesystem writes use temporary directories;
publishing uses fake clients and CI orchestration uses dry-run inputs. Running
this group does not execute a release build or publish to external storage.

Domain API and event discovery is recursive. API tests use pytest's importlib
mode because separate domain directories can contain `test_http_router.py`
without package markers. Storage also includes customization scope migration
and memory migration tests. A selection regression verifies these formerly
missing domains and the socket suites are included exactly once. The new
installation group is enabled by root `pnpm test:ci`; it cannot silently skip its
real-daemon cases for lack of the manual process-test opt-in.

Installation user flows run the production controller, HTTP server, SQLite
migrations, JSONL stores and Socket.IO server. Their reinstall callback keeps
the checkout's executable; the active-reinstall fixture downgrades only its
private database to 0003 after confirming the old HTTP listener has stopped.
The replacement must migrate it back to head and preserve the user's chat.
Binary download/extraction and publication are covered separately by bindings
and artifact contracts. These tests do not exercise an OS package installer or
the Desktop auto-updater, and do not call a hosted model.

The reconnect fixture imports the checkout's SDK alongside Runtime. Depending
on a previously installed SDK masked a real fixture startup exception behind a
30-second timeout. The real Runtime reconnect suite exercises both the unchanged
35-second upstream inactivity deadline and production socket heartbeat timing.
It does not need Electron or Xvfb; native Desktop reconnect remains a separate
explicitly provisioned check.
