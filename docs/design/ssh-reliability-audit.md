# SSH reliability audit

Goal: test all supported SSH paths and improve reliability without weakening
account, machine, endpoint-generation, process-identity or storage ownership.
The implementation and authorized live pass cover a macOS client and the
existing `devbox` profile (Linux x86_64), plus controlled failure injection.
The remaining platform/release gates are listed below; these results are not
a claim that every SSH server, operating system or production network is proven.

## Scope and evidence gates

| Path | Required behavior and evidence |
| --- | --- |
| Identity/configuration | Direct host, IPv4/IPv6, alias, explicit username/port/key, agent, encrypted key, Include/Match and ProxyJump. Distinct logins must never share a host connection, endpoint or Space. Exercise the real OpenSSH resolver/argv and isolated config files. |
| Authentication | Password, public key, passphrase, keyboard-interactive/MFA, unknown/changed host key, rejection, cancellation, multiple views and reattachment. Native PTY/ConPTY interaction must preserve one connection and keep credentials out of replay/logs/persistence. |
| Command bridge | Unicode/binary input, large transfers, stdout/stderr, exit status, streaming backpressure, command-slot saturation, cancellation, deadline, malformed frames, unauthorized callers and shutdown. Exercise the production Python bridge and real sockets; verify child-process cleanup and detached-daemon survival. |
| Runtime provisioning | Cached launcher, exact release/protocol compatibility, direct download, binary-safe copy fallback, checksum/size rejection, atomic activation, missing system Python and managed-interpreter fallback. Auth travels through stdin; readiness, version and user identity are verified before endpoint publication. |
| Runtime failures | Retryable startup/readiness versus terminal migration/data/version/auth/storage failures. Recovery stays actionable, bounded and correctly classified. Force stop requires confirmed process/account/generation identity, never broad kills or data deletion. |
| Forwarding/streaming | Authenticated HTTP and WebSocket, binary POST, long streams, client disconnect, half-open connection, upstream replacement and token rotation. Stable relay survives transport-only recovery; stale/unauthenticated traffic cannot borrow a replacement endpoint. |
| Recovery | Process exit, transient/two consecutive health failures, resume, overlapping probes, fast re-forward versus full bootstrap, bounded immediate attempts and quiet retries. Independent hosts remain independent; cancelled/retired attempts cannot publish. |
| Spaces/projects | Empty machines, folder registration/retry/deduplication, machine switching, inactive streams, disconnect/remove, logout/re-login/account change, late results and force confirmation races. A disconnected SSH Space never falls back to local. |
| Consumers | Folder discovery and repeated directory names, files, Git/worktrees, terminals, chat HTTP/WebSocket, settings, Marketplace and integrations all use their owning runtime. Include native entry-point interactions, not only source-wiring assertions. |
| Platforms/live hosts | macOS and Windows clients; supported glibc Linux and macOS remote architectures. Unsupported remote OS/libc/architecture fails clearly. Live checks need authorized disposable machines and isolated runtime/data roots before destructive recovery tests. |
| Soak/fault injection | Repeated connect/drop/reconnect/cancel/disconnect cycles, parallel hosts and commands, delayed/reordered results, high-output transfers and resource cleanup. No listener/socket/process growth, stalled promises or stale authority. |

## Implemented reliability fixes

1. **Setup-wide deadlines and cancellation.** The command budget starts before
   SSH readiness and SOCKS negotiation. Cancelling or timing out a command
   detaches its readiness waiter, closes its negotiating socket and releases
   abandoned input/output streams without cancelling another consumer's
   authenticated SSH process.
2. **Owned socket teardown.** A session owns sockets before the TCP/SOCKS
   handshake finishes, so closing it promptly rejects pending connection work.
   The shared abort lifetime avoids one EventEmitter teardown listener per
   negotiating socket. A controlled 100-attempt, 20-way cancellation soak
   verifies all peer sockets close and no session listeners accumulate.
3. **Login identity isolation and migration.** Explicit users on the same
   config alias have different host/project keys; POSIX username case is
   retained. Existing Space identity/customization/projects survive migration.
   Cached chat selections migrate only with one provable owner; ambiguous UI
   selections are forgotten without deleting Runtime chats or project data.
4. **Generation-correct health checks and forward reuse.** Pending health probes
   coalesce only within their actual forward entry. A replacement cannot borrow
   an old port/token's result. Reuse requires the same host, login, key, port,
   target and Runtime transport token; changed authority is validated again.
5. **Native shutdown draining.** Auth-scope reset and app shutdown await retained
   and already-retired PTY exit callbacks. This fixed a reproduced native
   Electron exit crash after successful SSH scenarios. The drain is bounded to
   two seconds, not a guarantee that an unresponsive process has exited.

Owning code: `terminal-session.ts`, `host-connection.ts`, `config/store.ts`,
`ssh/service.ts` and `tunnel-manager.ts`. Existing unrelated Spaces follow-up
changes were preserved; they are not all part of this SSH pass.

## Current evidence (2026-10-05)

- Fresh initial Desktop SSH/remote/Space baseline: 267 tests, 259 passes,
  zero failures, eight skips. Six skipped tests require the local native
  authentication fixture; the other two are opt-in external-host tests.
- Final focused Desktop SSH/remote/Space/streaming run: **293 tests, 291 passes,
  zero failures, two opt-in skips**. Both skipped entry points were separately
  exercised against the authorized dev box.
- Included native OpenSSH authentication: **13 passing cases**. Password,
  public key, encrypted key/passphrase, private ssh-agent, MFA, Include/Match
  alias resolution, two-hop ProxyJump, unknown-host acceptance/decline,
  changed-key refusal, rejected-password correction, cancellation and retained
  authenticated traffic all ran with synthetic credentials/private config.
- Native Electron connection-dialog acceptance: **one passing test**, four
  real SSH processes and six rendered interaction checks (input, close,
  retention, host refresh, cancel and reopen). Successful clean exit was checked.
- Native Electron + real dev-box Runtime acceptance: **one passing test with
  seven scenario checks**. Real bootstrap/auth stdin/user validation; explicit
  project activation; repeated nested directories; 1 MiB binary write/read;
  Git staging; disconnect/reconnect; actual bundled chat WebSocket auth/join
  and recovery; transport loss; promote/kill/reconnect; wrong-user refusal
  and recovery. Transport-only loss preserved relay URL, endpoint generation,
  daemon PID, transport token and chat.
- Live retained-session stress run: **two passes** (suite plus devbox). Verified
  5 MiB input hashing and slow/backpressured output hashing, 20 concurrent
  commands, deadline/cancellation, and six native reconnect cycles with five
  concurrent commands per cycle. No installed Runtime lock/data was accessed.
- Live Runtime CLI: **five passing cases**. Opaque Unicode/shell-like auth
  stdin, malformed input, auth refresh, status-watch EOF, restart/token rotation,
  modeled version upgrade/concurrent startup, foreground/detached/reload,
  synthetic database rebuild/chat recovery, and identity-fenced force-stop of
  a frozen private Runtime. Incorrect birth identity was refused; correct stop
  and restart preserved the synthetic chat/transcript hash.
- Local Runtime CLI, process identity, daemon-control/upgrade and fixture
  regression run: **364 passes**. After subsequent test-harness-only changes,
  fixture regression tests were rerun: **nine passes**.
- Node typecheck still reports only the four existing `electron.vite.config.ts`
  diagnostics (TS2769 at 19/37/67; TS7006 at 74). This is not a clean whole-project
  typecheck claim. `git diff --check` passed.

The live Runtime fixture deploys this checkout's complete Runtime/SDK source and
validated bundled resources over a private copy of packaged third-party
dependencies. Import assertions prevent accidentally testing an older installed
Runtime. This is source/packaged-dependency acceptance, not release-artifact proof.

Test-harness fixes include: native socket testing now replaces
its client after an explicit endpoint retirement (but keeps it through a
transport-only drop); compressed SSH fixture channels stop piping at transport
EOF instead of writing into ssh2's freed encoder. Structured CLI refusals are
accepted from stdout or stderr, matching the actual command contracts.

The pre-commit rerun passed the expanded SSH/Spaces focused suite and all
**41 Runtime stop/fixture checks**. Additional Desktop follow-up checks had
**224 passes and two failures**: the existing MR follow-up-chip and review-comment
markup assertions also do not match `origin/master`. Sandbox-denied process
inspection and loopback-listening checks passed when rerun with the required
permissions. The staged whitespace check passed.

## Reproduction

From `apps/desktop`, start the disposable authentication server with a
private info path and an independently installed test-only `ssh2` module:

```sh
ssh_fixture_dir="$(mktemp -d)"
export SSH_FIXTURE_INFO="$ssh_fixture_dir/connection.json"
export SSH_FIXTURE_LIBRARY=/absolute/path/to/ssh2
node tests/fixtures/ssh-password-server.mjs
```

Then run the focused suite with that `SSH_FIXTURE_INFO`:

```sh
node --import tsx --test tests/ssh-*.test.mts tests/remote-*.test.mts \
  tests/space-manager.test.mts tests/space-store.test.mts \
  tests/desktop-stream-manager.test.mts
node --import tsx --test tests/e2e/ssh-dialog.test.mts
```

Live opt-in variables and commands are documented in
`apps/runtime/tests/ssh/README.md`. The retained-session stress test uses
`CAIRNLY_RUN_SSH_LIVE=1` and `SSH_TEST_HOSTS`; omit `runtimeLockPath` to avoid accessing
an installed Runtime. Do not reuse real account tokens or production data roots.

## Remaining acceptance limits

- Native Windows/ConPTY and macOS/Linux-arm64 remote runs need additional
  authorized test machines. Windows resolver/argv/prompt behavior and remote
  OS/architecture/libc rejection have controlled coverage, not native-platform
  acceptance proof.
- Fresh signed installer, artifact download/update, live hosted OAuth and actual
  provider LLM streaming were not exercised by these private Runtime tests.
- Six reconnect cycles and controlled socket cancellation are bounded stress
  checks, not a multi-hour network/VPN/sleep soak or every SSH config/certificate
  combination. No throughput or end-user latency speedup is claimed.
- The native SSH dialog was rendered; the dev-box consumer test uses Electron
  main-process production clients/APIs, not the entire rendered application.

## Safety and delivery

Preserve unrelated changes. Test runs do not authorize publishing; commit and
push only when separately requested. Do not replace a user's daemon, modify real
known-hosts/config, or delete user data as part of a test. Use private temporary
fixture directories and synthetic tokens.
Live runtime replacement/force-stop requires a dedicated authorized test
instance. Record missing evidence explicitly; do not declare the broad goal
complete based on unit tests alone.
