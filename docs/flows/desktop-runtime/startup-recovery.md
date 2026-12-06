# Slow startup and automatic connection

Managed local Desktop startup uses `ensure --allow-pending --json`. The Runtime
CLI retains ownership of discovery, upgrades, process identity, readiness and
shutdown. The initial connection wait has a ten-second foreground expectation,
bounded by the caller's existing overall command budget. If the same worker is
still alive, the CLI returns `pending: true` instead of reporting startup failure.
It releases its operation lock so an explicit stop or restart can proceed.

The launcher publishes a separate `runtime.launch.json` receipt containing the
child PID, process birth identity and storage scope before returning. Discovery
uses it while `serve` is still importing and has not published `runtime.lock`.
Another ensure therefore waits for that worker. The worker ignores its own
receipt and publishes its normal endpoint lock. Stale receipts use the same
identity checks as other launch records; a PID alone never authorizes signalling.

The adapter then uses one persistent `status --startup --watch --json` process.
Each empty stdin line requests a fresh observation. This mode never launches,
upgrades or stops a daemon. It distinguishes an occupied lifecycle operation,
a live worker, a process exit and a permanent readiness error. A failed monitor
retries with the existing transport backoff; it is not evidence of daemon death.
Once readiness is observed, `ensure` revalidates identity and returns the endpoint
and token together. A continuation never repeats an earlier `--restart` request.

## Time policies

| Boundary | Policy |
| --- | --- |
| Launcher extraction/version command | Existing eight-minute command limit; a timeout does not authorize automatic image restoration |
| Initial managed connection wait | Ten-second foreground expectation; a live worker becomes pending |
| CLI operation lock/upgrade | Existing overall `--timeout` budget, default 480 seconds; phases do not reset it |
| Waiting for process publication | Delayed message after 10 seconds |
| Initializing storage or services | Delayed message after 120 seconds in that phase |
| Database initialization/migration | Delayed message after 480 seconds in that phase; observation does not interrupt migration |
| Waiting for serving/readiness | Delayed message after 30 seconds |
| Contention observed during continuation | Delayed message after 30 seconds of observation |
| Individual CLI HTTP probe | One second per probe |
| Status monitor response | 30 seconds, then transport retirement and backoff |

Phase expectations are advisory, not deadlines for killing a daemon. The serving
worker publishes its phase and start time in `runtime.startup.json`, verified
against the process birth identity. This works during ASGI initialization, when
HTTP is not yet serving. Missing, stale or malformed progress metadata cannot
become authority for stopping or replacing a worker.

Desktop keeps its starting state. Login and onboarding show localized activity
messages from the Runtime's observed phase: checking data ownership, checking or
updating local data, opening chat storage and cleaning expired activity, recovering
attachments, recovering queued messages, preparing services, and checking readiness.
The delayed notice appears alongside that activity rather than replacing it.
Unknown phases use the existing generic message; readiness clears the activity.
Storage opening and each recovery phase use a 120-second soft expectation. It
connects automatically when ready. A process exit or permanent initialization
failure produces an actionable error. The login screen's enabled **Try again**
button actually retries startup, and a user retry clears a failed warm-up promise
without requesting fresh installation.

Normal quit cancels connection observation and invalidates queued startup work;
it leaves the user's daemon running. Update quit additionally calls CLI stop.
Cancellation during preparation prevents a late launch; cancellation during an
already-running CLI operation waits for that operation's existing safe boundary.
Desktop's existing 30-second update-quit wait remains a UI bound, not permission
to kill a daemon or discard storage ownership.

## Verified shutdown

Status and stop resolve the same process evidence: a live storage-owner
descriptor, the instance record, and the launch receipt. A missing, unreadable,
malformed or stale instance record cannot hide a verified storage owner. Stop
can retire that owner using its process birth identity without an HTTP endpoint.
A different PID answering the recorded port invalidates the endpoint; it does
not prove the recorded process exited and never authorizes a shutdown POST to
the unrelated endpoint. Reload supervisors remain valid for verified descendants.

`stop --json` reports success only after rediscovery finds no live runtime and
both storage leases can be acquired. Conflicting live records are refused before
signalling. A runtime appearing during shutdown is reported without chasing or
stopping it. Errors distinguish conflicting records, unverified identity, OS
permission denial, a process surviving escalation, replacement, and storage that
remains locked. Diagnostic details contain only process identity, record paths
and the failed stage; tokens are excluded. Stop never requests elevated privileges.

Record publication and cleanup share a short file lock. Cleanup compares the
inspected record while holding that lock, including the serving process's exit
cleanup, so it cannot delete a newer generation published by this implementation.
Already-shipped publishers do not participate in this new lock protocol; their
concurrent writes cannot receive the same serialization guarantee. Discovery and
storage leases remain the final checks. Stale descriptors with released leases
and unreaped zombie processes no longer count as running daemons.

## Compatibility and validation

Plain `ensure`, `restart` and SSH `remote-up` retain their bounded one-result
contracts. SSH `remote-up` still emits exactly its seven success fields. This
iteration changes managed local Desktop continuation; it does not claim that the
SSH connection UI has adopted the new pending protocol.

`make test` includes `test-runtime-startup`: real Python process regressions for
late process publication, repeated ensure, stop-before-port, process exit,
descriptor-only shutdown, conflicting records, replacement preservation and zombies,
plus adapter cancellation, restart, error and extraction-timeout regressions.
Tests remain in the test process, not artifact compilation.

For native Electron validation on macOS with the sibling Runtime virtualenv and
workspace Node dependencies installed:

```sh
cd apps/desktop
CAIRNLY_RUN_STARTUP_E2E=1 node --import tsx --test tests/runtime-startup-native.test.mts
```

The fixture uses temporary data, synthetic faults and loopback services. It runs
the production CLI adapter, Runtime, Orchestrator, preload, host-state projection
and login component. It verifies delayed UI recovery, same-PID reuse, renderer
transport authentication, permanent error display, an actual retry-button click,
and stopping during startup. Workspace discovery and hosted auth/metadata are
fixture substitutes; this is not a packaged release or hosted-login test. The
fixture renders the component without the full app stylesheet. Native Windows
and Linux behavior, installed Beta artifacts and the remote SSH UI require their
own validation.

## Ownership across upgrades

Lifecycle commands serialize on `<data-root>/.runtime-control.lock` before taking
an instance's compatibility control lock. Desktop, CLI and SSH clients targeting
the same data now share that lifecycle boundary regardless of client name or
executable version. Direct `serve` calls and older clients remain fenced by the
serving process's lifetime storage leases. Different data roots or database
scopes are never interchangeable.

The serving owner publishes schema 1 metadata beside both existing storage
leases (`.runtime-owner.lock.json` under the data root and the database-adjacent
owner descriptor). These contain the same logical owner: generation ID, PID and
process birth identity, data root/database, runtime version, channel, API version,
user scope, executable, port, and a verified reload supervisor when applicable.
The old `runtime_lock` path remains a compatibility hint. Discovery does not
require that file or its containing version directory to exist.

Transport credentials live separately in `<data-root>/.runtime-connection.json`.
Publication uses a private temporary file and atomic replacement (0600 on POSIX).
Readers accept credentials only for the same owner generation and process.
Shutdown removes only that generation's metadata while its leases are held. The
versioned `runtime.lock` is still published for shipped clients and can supply
credentials when its process identity and endpoint match the owner.

A fresh install acquires storage and publishes this format. Upgrade stops a
verified older owner in the same channel, confirms that storage is released,
then starts the replacement. It preserves the existing database and JSONL files;
normal schema migration still runs under the storage lease. Newer/unknown
versions, unknown descriptor schemas, mismatched scopes, conflicting live
records, permission denial and ownership appearing during shutdown refuse
unsafe replacement. Missing/malformed metadata does not make held storage free.
After a crash or reboot, released OS leases allow stale metadata to be replaced;
an unreaped zombie is not an active writer.

Shipped descriptors lack version, endpoint and scope fields. Their existing
instance record remains the first compatibility route. If that record is gone,
the CLI can inspect only the verified owner's loopback listeners and match live
health to its PID, generation, version, channel, scope and expected instance
fingerprint. If those checks fail or health is unavailable, it refuses takeover.
Historical fingerprints use the requested version even when Desktop pins the
current instance with `CAIRNLY_RUNTIME_LOG_ID`. That override still controls ordinary
current-instance lookup; it cannot substitute the new ID for the old owner's ID.
SSH `stage-auth` uses this same verified handover when a legacy owner has lost
its transport credentials; it stages auth only after storage is available, then
`remote-up` starts the new daemon. Progress remains on stderr and success remains
one JSON result. Same-version credential loss requires an explicit restart.

`make test-runtime-startup` (also reached by root `make test`) includes descriptor
publication/refusal tests, concurrent local/SSH clients, real daemon upgrades,
legacy record formats, missing instance directories, and SSH auth/reconnect,
restart and crash recovery with database/JSONL preservation. Installed legacy
packages can additionally be tested in temporary data directories by running
`test_daemon_upgrade_e2e.py -k installed_legacy` with `CAIRNLY_TEST_LEGACY_PACKAGE`
pointing at the installed `local_runtime` package; use a Python interpreter
compatible with that package's native dependencies. These optional cases skip
when no legacy package is supplied. They do not operate on installed user data.
Set `CAIRNLY_TEST_DESKTOP_ENV=1` to run those installed-package cases through the
Desktop `runtimeInstanceEnv` builder too (Node and workspace bindings dependencies
are required). The default target also tests that builder with the shipped
descriptor format, including its explicit instance-directory and log-ID overrides.


## Stable releases before storage leases

Stable 26.903.3 only publishes a versioned `runtime.lock`; it has no storage
owner descriptor or lifetime lease. When that record is absent, startup inspects
Runtime serve processes before opening storage. Automatic handover requires
matching client identity, scope, older same-channel version and instance paths,
the expected open database, a retained process birth identity, and matching
process-owned loopback health. It never scans arbitrary ports or exports the
process environment. Status polling does not enumerate processes.

Unrelated processes, other data directories, exited processes and zombies do
not block this fallback. Missing evidence, inaccessible process metadata,
unknown versions, unsupported reload ownership, or refused shutdown fail closed
with `recovery: restart_computer`. The CLI tells the user to restart the computer
and reopen Cairnly; restarting Desktop alone does not guarantee a detached legacy
daemon exits. The serving worker also rejects discovered legacy writers, so
calling `serve` directly cannot bypass the handover guard. This cannot retrofit
leases into an old binary launched independently after the check.

The default test target reproduces a pre-lease daemon losing its complete
instance directory with Desktop's actual launch environment. To also exercise
the installed stable 26.903.3 package with production migrations and synthetic
chats, set `CAIRNLY_TEST_PRELEASE_PYTHON` to its PyApp Python and run
`tests/runtime/test_stable_upgrade_e2e.py`. It covers live handover, a missing
record, graceful exit and a crash leaving a stale record, and verifies schema
0003-to-0004 migration, JSONL preservation, chat visibility and daemon reuse.
The four installed-package cases skip when that interpreter is unavailable.


Default SSH instances have no Desktop client UID. Their pre-lease fallback
requires a nonempty matching user scope and no explicit client/instance
identity on either side, plus the same installation/data root, open database,
older same-channel version and verified process-owned health. `stage-auth`
performs that handover before persisting credentials; `remote-up` then starts
and reuses the replacement. Explicit clients cannot adopt a default SSH owner
through this exception.

Root `make test` prints Python case names and the slowest Runtime cases. Its
Runtime targets use this checkout's SDK so a stale installed SDK cannot make
source tests exercise incompatible interfaces. The startup target includes all
CLI tests, settings/path regressions, ownership and upgrade suites, and the
changed Desktop onboarding/startup tests. Native Electron and installed-package
cases remain opt-in when their required runtime/artifacts are unavailable.

Runtime manifest and binary requests identify themselves as
`Cairnly-Runtime-Downloader/1`. JFrog otherwise redirects Electron's browser identity
to an HTML UI, causing SSH artifact discovery to fail despite a valid upload.
This changes only artifact request headers; Desktop retains Chromium's system
proxy and certificate handling, and downloaded binaries still require matching
hash and size. Root `make test` includes the artifact resolver/download tests.
With `CAIRNLY_RUN_STARTUP_E2E=1`, `runtime-artifact-native.test.mts` also exercises the
real Chromium transport against an isolated server that reproduces that redirect.
