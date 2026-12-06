# Auth and Runtime daemon ownership

Runtime transport authentication protects client APIs, including session reads,
credential staging, logout, and login-URL discovery. Browser navigations to
`/api/auth/login` and `/api/auth/callback` use a separate router without the
transport bearer dependency: a system browser cannot supply that header.
The callback still exchanges the authorization code with Supabase using the
login state and the PKCE verifier the runtime kept. No Runtime transport token enters the browser URL.
`tests/auth/test_browser_login.py` exercises this boundary through the assembled
Runtime app with transport authentication enabled, real credential persistence,
and a fake Supabase (`tests/supabase_fake.py`). It covers the PKCE code
exchange, unknown-state rejection without an exchange, and protection of the
client APIs.

Runtime auth validation, refresh and logout perform network I/O. Refresh is
serialized by one lock because a rotated Supabase refresh token can be spent
only once. Validation applies its
result only if the captured generation is current. Logout clears only the
captured credential: cache invalidation or revalidation of that same credential
cannot cancel logout. A delayed validation or revoke response cannot
replace a newer login, restore a logged-out credential, or clear a newer session.
Failed durable credential writes leave the cache unchanged. Auth notifications
follow the committed generation.

Prompt admission tracks auth, network, and shutdown holds separately. Recovering
connectivity releases only the network hold; signing in releases only the auth
hold. Neither can reopen a manager that is draining for shutdown. A restarted
Runtime creates a new manager and can resume durable pending interactions.

The serving ASGI process acquires an OS file lock for both the canonical data
directory and canonical database path before opening persistent stores. This
covers different client identities, Runtime versions, symlink aliases, and
database-path overrides. Hard-linked databases are rejected because distinct
paths cannot safely identify their shared storage. Filelock manages lock-file
creation and removal; the OS lock establishes ownership, not file presence.
Application code never removes a held lease file. Contention fails closed.

The owner publishes its PID, process start time, generation, storage paths, and
instance-lock path in atomic discovery descriptors. `/health` and `/ready`
expose the owner generation. Discovery checks the serving generation before
using another instance's endpoint. A PID alone never authorizes shutdown.
On Linux, descriptors also carry boot ID and process start ticks, which remain
stable across wall-clock changes. On macOS, markers contain the boot-session
UUID and the kernel's unadjusted process birth timestamp, read through libproc.
They do not use psutil's observer-dependent wall-clock correction. Shipped
macOS descriptors without a marker are recognized by matching their timestamp
to the kernel birth timestamp; a mismatch remains ambiguous, since older
publishers may already have applied a clock correction. No descriptor migration
is needed. New owner and launch records publish the marker automatically.
A verified different process retires a stale
record without signalling it. A wall-clock mismatch in an older Linux record
remains ambiguous and fails closed.
For shipped records with only `started_at`, a process created after a valid,
past publication timestamp cannot be the recorded owner. Status, stop, upgrade,
and the worker storage check retire that stale record without signalling the
process. Argv must also exclude a possible Runtime invocation: clock changes
can affect legacy wall times, including Linux's recalculated process birth time.
Missing timestamps or
unreadable evidence remain ambiguous; startup reports `legacy_identity_unverified`
with the PID and lock path rather than claiming a different client owns the data.

## CLI ownership boundary

Desktop constructs a private environment for Runtime CLI launches. It does not
publish Runtime storage paths or the managed toolchain PATH through global
`process.env` mutation. Terminal panes receive their own toolchain PATH;
unrelated Desktop children do not gain Runtime settings from startup. Explicit
launch-time overrides remain supported. This boundary does not sanitize every
child launched inside Python; those execution environments are a separate
boundary.

Desktop keeps one Runtime CLI adapter for startup, monitoring, restart, and
shutdown. It prepares the launcher and invokes it asynchronously. The Python CLI
owns discovery, compatibility, process identity, ownership, readiness deadlines,
and every daemon start/stop decision. Desktop consumes the returned endpoint and
transport token, then loads its workspace and user metadata.

Electron main and the renderer have separate credential maps. Before publishing
an initial view or state patch, main sends the local endpoint and transport token
together on the trusted IPC channel. The renderer installs that credential
synchronously before view subscribers can make HTTP or Socket.IO requests.
The credential stays outside persisted view state and diagnostic snapshots.
Renderer reload and same-port daemon replacement both refresh this handshake;
retiring an endpoint clears its old credential. A Socket.IO authorization error
requests main's authoritative session check instead of directly logging out.
CLI status observes credentials without adopting them. A changed endpoint or
token triggers `ensure` so main installs the new connection before publishing
it to the renderer. Transport authorization failure is distinct from an expired
user session, including when the old transport error envelope is returned.

Update installation bounds Desktop's wait for CLI stop at 30 seconds, including
time queued behind launcher preparation. A timeout lets Desktop exit and logs a
warning; it does not release Runtime storage ownership or signal a process from
Desktop. The next CLI launch must still verify and hand over any surviving daemon.

```mermaid
flowchart LR
    Desktop[Desktop UI and metadata] --> Adapter[One CLI adapter]
    Adapter --> CLI[Runtime CLI: ensure / status / stop]
    SSH[SSH transport and installation] --> Remote[remote-up protocol adapter]
    Remote --> CLI
    CLI --> Lease[Storage ownership and process identity]
    CLI --> Worker[Runtime serving worker]
    Worker --> Stores[Existing stores and JSONL transcripts]
```

Managed local Desktop also supports [pending startup and automatic connection](startup-recovery.md).

The managed command contract is:

- `ensure --json` returns one ready endpoint or one structured failure. It
  reuses a compatible daemon, starts an absent daemon, or safely replaces a
  verified older daemon owned by this instance. Automatic replacement requires
  an older release in the same channel, or an older API in the same release and
  variant. Unknown versions, newer versions/APIs, and other variants are refused.
  A slow health probe never authorizes killing a live daemon.
- `remote-up --json` calls the same `_ensure_runtime` controller as `ensure`.
  It preserves SSH's seven-field success response and failure output on stderr;
  its only separate logic is protocol formatting and failure diagnostics.
- `ensure --restart --json` explicitly replaces this instance. `restart --json`
  is an alias using the same controller and returns once the detached daemon is
  ready. Use `serve` for a foreground process.
- `status --json` includes `running`, `healthy`, `ready`, `ready_error`, and
  connectivity facts. A different instance's storage owner is never reported as
  this client's ready endpoint.
- `status --watch --json` keeps a read-only CLI process open. Each empty line on
  stdin requests exactly one fresh status line on stdout; EOF exits. It does not
  cache observations, start a daemon, or acquire its storage lease. Auth staging,
  database rebuild, and server imports load only in their owning commands.
  The monitor also reuses one HTTP client with bounded connections for its live
  health/readiness probes, closing the transport when monitoring ends.
- `stop --json` waits for the verified owner to exit and returns a structured
  result. Failed or ambiguous shutdown does not authorize launching a replacement.
  An identity refusal includes the PID, lock path and `identity_unverified`
  reason. Shutdown captures the process birth identity before graceful waiting
  and keeps that handle for escalation, so a recycled PID cannot change its target.

Control commands, including SSH `remote-up`, serialize on an instance operation
lock; the serving worker's storage lease independently arbitrates competing
instances. Readiness is accepted
only after the CLI rechecks the serving PID, port, owner generation, and transport
token. Both startup commands reject a missing transport token. Workers
use the launching CLI's Python interpreter, so a different binary on PATH cannot
silently change the running version. Source reload preserves the scope and
transport token in the serving worker.

Before starting a worker, `ensure` scans version-specific launch records for
the same database. It retires only a strictly older release in the same channel
whose client ID, nonempty client UID, and storage scope match. Shipped legacy
records without database/scope fields require matching PID and scope from
health. Unavailable health leaves their ownership unknown and blocks startup.
It validates all candidates and the current storage descriptor before stopping
anything, then rechecks each launch record under that instance's control lock.
Other clients, unknown versions, and downgrades are refused. If a newer worker
already failed initialization because the old daemon was still present, the
CLI replaces that failed worker after the predecessor exits. Plain `ensure`
also retries an existing worker once when its recorded startup cause is
`runtime_storage_owned` and the legacy-writer check now passes; generic storage
errors still require repair. The ASGI legacy
writer check remains in place; `serve` alone does not perform this handover.

SSH `remote-up` shares the complete upgrade, reuse, launch, readiness, and recovery
controller with local `ensure`. Both wait for a temporarily unhealthy live owner,
launch once if that owner disappears, and refuse to launch after the operation's
deadline is exhausted. SSH no longer starts workers through a separate
`serve --print-port-and-detach` subprocess or has its own readiness loop.
Successful `stage-auth` updates the live owner's session; it does not
prove that owner runs the newly installed release. Shipped SSH/default instances
omit Desktop client IDs. Their handover additionally requires both exact
versioned default-instance paths, a matching explicit user scope and canonical
database, and a verified launch record. Custom instance paths and missing or
conflicting ownership evidence remain refused. SSH workers launch with the
invoking CLI's interpreter, and their serving release is checked before adoption.

Shipped pre-lease default SSH records can omit both scope and database fields.
Their upgrade requires the exact version/platform/user instance path, live
health matching PID, version, variant and user scope, and process inspection
confirming the expected database is open. Explicit conflicting record fields
are never overridden. Identity is rechecked under the predecessor control lock
before shutdown; all candidates are validated before any is stopped. Other
users' daemons remain running. The known historical stable build
`26.703.0-beta.626060526` is accepted only as a verified pre-lease `prod` default
instance upgrading to a newer stable release; this does not permit general
Beta-to-stable handover. Auth staging preserves structured lifecycle error codes
and owner diagnostics instead of replacing them with `auth_stage_failed`.

An SSH `runtime_identity_mismatch` means the launcher and serving daemon differ;
it does not establish a data-version problem. Desktop reserves the newer-data
update message for `runtime_too_old_for_data`.

When a legacy daemon has no `process_started_at` and its health endpoint cannot
respond, shutdown additionally verifies its recorded UTC launch time and its
Runtime `serve` command and user scope. A process created after the lock was
published cannot be that lock's owner. Missing, future, ambiguous or unreadable
evidence is refused, and a present but mismatched exact start time never falls
back to legacy identification. The verified process object is retained through
terminate/kill so PID reuse during escalation cannot select a different process.

The adapter coalesces equivalent requests and orders stop after pending startup.
Desktop invalidates startup on quit, including startup still preparing the
launcher. Automatic recovery invokes `ensure`; only an explicit restart requests
`--restart`. Managed monitoring reads CLI status without a second HTTP probe.
Desktop has no separate daemon startup timer or HTTP shutdown-and-sleep path.

The shared adapter reuses one status monitor across polls, coalesces concurrent
readers, and bounds response size and response time (30 seconds). A failed monitor
is retired and its next launch backs off from one second to at most 30 seconds;
automatic recovery still calls `ensure`, which reuses a healthy daemon. Status
never adopts a changed transport token. The host adopts endpoint and token
together after `ensure`. A monitor cannot keep a one-shot client alive: client
exit closes its input pipe, explicit stop closes it, and an unused adapter retires
it after two minutes. Closing a monitor never stops the daemon.

Launcher discovery, packaged binary staging, PyApp extraction/restore, and
prerequisite installation remain outside Python because the interpreter may not
yet be runnable. Runtime output goes to `runtime.log`, which Desktop already
tails. Explicit `CAIRNLY_RUNTIME_URL` attachments remain externally managed: their
adapter probes HTTP and never stops the attached process. Desktop's historical
Runtime inventory is read-only diagnostics. SSH still owns remote installation,
credential transport, and tunneling; Runtime owns the daemon lifecycle. Legacy
`stage-auth` compatibility handling and direct `serve --print-port-and-detach`
remain available. See [the unification validation](runtime-lifecycle-unification.md)
for real-process coverage and [SSH acceptance](ssh-acceptance-validation.md)
for all lifecycle commands over SSH and Electron's connection/recovery workflow.

## Lifecycle

1. The CLI serializes lifecycle operations for its own instance and publishes its launch
   identity. Lease-aware launch records carry `storage_owner_protocol: 1` so
   simultaneous launchers are not mistaken for legacy daemons.
2. The serving worker acquires both storage locks. A competing worker fails
   startup before opening stores, and the CLI returns a nonzero exit status.
   Known running legacy daemons targeting the same database block initialization.
3. Each acquired resource immediately registers cleanup. Partial initialization
   closes those resources and serves a structured readiness error while retaining
   ownership until the process exits.
4. Graceful shutdown drains work, joins prompt tasks and event subscribers, and
   closes stores before releasing ownership. Process death releases the OS locks;
   stale discovery metadata does not prevent the next owner from starting.

If a shutdown callback ignores cancellation, the CLI escalates its verified
daemon through terminate/kill and waits for process exit. A timed-out join must
not release storage while a writer is still alive. Real-process tests exercise
stuck event-bus and Socket.IO close callbacks and verify ownership remains held
until exit. Forced exit is not a guarantee that uncommitted work was saved.

Runtime's platform process-tree policy (`harness/process_lifecycle.py`) puts a
launched child in its own session or job and escalates termination across the
tree. Native Windows tree cleanup and descendants that detach into a separate
session need their own validation.

Credential staging acquires ownership when the target scope is offline. When a
verified owner is online, staging sends the credential to its authenticated
`POST /api/auth/stage-session` endpoint, which checks the requested user scope and
updates its durable credential and cache together. Scope finalization and explicit
database rebuild also acquire ownership before opening the target storage.

The Runtime CLI refuses to stop, replace, or implicitly adopt a
different instance that owns the requested storage, including one that wins a
race during startup. Stop that instance directly before replacing it, or use the
existing explicit Runtime attachment mode. Automatic client attachment and
ownership transfer are separate work.

## Scope and validation

Transcripts remain JSONL. No migration `005`, new SQL schema, stream database,
or queue protocol is introduced. Fault testing also led to three storage fixes:
append durably quarantines an invalid unterminated tail before writing, while
preserving complete records. Strict recovery still rejects interior corruption;
see the [older Beta repair note](legacy-beta-history-repair.md) for files already
affected before tail quarantine was introduced.
Compaction marks a prepared segment pending before writing it, then removes the
marker after committing its index. Filesystem recovery excludes pending files.
If a crash loses the commit acknowledgement, the next indexed write completes
publication before adding new turns. Until then, the unchanged predecessor
preserves those turns during a rebuild. Scope migration preserves existing
destination history and retries identical prepared files. Pending compaction
markers travel with their segments and publish first. If prepared files diverge
after a failed migration, use the [preserving support procedure](scope-migration-recovery.md);
automatic reconciliation remains a follow-up.

Compaction markers now carry an optional `carried_message_id`. This transfers
visible ownership of the triggering prompt while retaining its old bytes for
recovery. UI history and forks honor the marker even after the active prompt is
edited or truncated. Existing JSONL records remain readable; an older Runtime
that does not understand the marker may display both retained copies. Downgrade
compatibility needs separate validation.

Compaction markers may also carry `carried_context`: model-only text from
capabilities whose state must outlive the summary. Today that is the unfinished
todo list. The agent sees it after the summary; the UI compaction card shows
only the summary. The todo list stays out of the system prompt, where every todo
update would change the prompt prefix and defeat provider prompt caching; todo
tool results carry the current list instead.

Focused validation covers auth response ordering, credential write failures,
storage aliases and overlaps, partial startup, stale PID safety, task cleanup,
client lifecycle conflicts, structured CLI errors, and stop/start ordering. The real-process regression starts two CLI
daemons against one isolated data directory, verifies exactly one becomes ready,
stages auth from a third process, rejects unauthorized and wrong-scope staging,
kills the owner, and verifies a new owner reads the persisted credential. A second
real-process regression races independent `ensure` clients, verifies same-instance
reuse, refuses peer stop/restart, and exercises explicit restart and idempotent
stop through `cli.main`.

The opt-in bindings process test crosses the unmodified Node adapter, `uv`,
Python CLI, and ASGI worker. It checks normal and reload launches, independent
same-instance reuse, peer refusal, credential rotation, workspace/chat retention,
crash recovery, and stop/start ordering. It uses the sibling Runtime virtualenv
without syncing dependencies, isolated temporary paths, and closed loopback URLs
for external services. From `packages/runtime-bindings`, run:

```bash
CAIRNLY_RUN_RUNTIME_CLI_E2E=1 node --import tsx --test tests/node-runtime/runtime-cli-process-e2e.test.ts
node --import tsx --test tests/streaming/socket-transport-e2e.test.ts
```

The Desktop MCP smoke runs its host inside native Electron, starts the built
sidecar, and uses Runtime's per-chat `DesktopMcpHost.for_chat` connection for tool
discovery, ping/echo, chat routing, and the cancellation endpoint. Browser listing is a test fixture;
this does not exercise a rendered browser surface. Build Desktop first, then run
from `apps/desktop`:

```bash
CAIRNLY_RUN_DESKTOP_MCP_RUNTIME_SMOKE=1 node --import tsx --test tests/desktop-mcp-runtime-consumption.test.mts
```

These checks ran on macOS. Native Windows/Linux startup, packaged Desktop, hosted
Supabase integration, and rolling coexistence with older daemons require
their own validation. Older binaries do not participate in the new storage lease;
the legacy check detects known existing writers but cannot retrofit the protocol
into an older process launched later.

Passing lifecycle tests do not establish persistence safety.

Owning code: `local_runtime/auth/facade.py`, `local_runtime/runtime/ownership.py`,
`local_runtime/main.py`, and the `local_runtime/cli/` package under
`apps/runtime/`. The thin command adapter and launcher preparation live
under `packages/runtime-bindings/src/node-runtime/`; Desktop wiring lives in
`apps/desktop/src/main/workspaces/`.
