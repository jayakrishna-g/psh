# SSH command and Desktop connection acceptance

The lifecycle unification in `352c2fc67` now has opt-in, repeatable acceptance
coverage through real SSH channels and Electron's production connection services.
The installed daemon and real user data are outside every test root.

Final results on macOS → Linux: **4 real SSH command scenarios passed**, **1 real
Electron scenario covering 5 connection workflows passed**, and **132 existing
Desktop SSH/remote-workspace regressions passed**. The external Electron case
was skipped in the ordinary suite and passed separately with explicit opt-in.
Python's four external cases also skip cleanly without opt-in. Ruff and
whitespace checks passed. No additional production changes were needed.

## Command coverage

| Entry point | Real SSH checks |
| --- | --- |
| `stage-auth` | Cold staging and live reload through stdin; UTF-8/shell-like token bytes stay opaque; empty, invalid UTF-8 and oversized inputs are rejected; `/whoami` validates against a synthetic auth service |
| `remote-up` / `ensure` | Start, reuse, upgrade from a modeled Beta 23 to Beta 27, concurrent calls through separate channels, one serving PID/token |
| `restart` | Old endpoint replaced, token rotates, the status watcher observes the replacement |
| `status` / `status --watch` | Live framed responses, restart observation, malformed request rejection, EOF closes the monitor without stopping Runtime |
| `stop` | Foreground/managed/reload processes exit; repeated stop succeeds |
| `serve` | Explicit foreground and detached modes, authenticated reuse, development reload; incompatible detach/reload flags rejected |
| `rebuild-database` | Missing confirmation refused without stopping the daemon; confirmed synthetic-data rebuild preserves the old DB and JSONL bytes and restores the chat after reauthentication |

## Desktop coverage

The Electron test uses the real `SSHService`, bootstrap, tunnel manager, relay,
auth validation and `WorkspaceManager`, with isolated Electron persistence:

1. Detect the remote platform, check the fixture launcher, stage the session over
   SSH stdin, start Runtime, tunnel it, validate `/health` and forced `/whoami`,
   then persist the Runtime-assigned workspace ID.
2. Disconnect and reconnect, reusing the daemon, transport credential and chat.
3. Terminate only the test's SSH ControlMaster. Health monitoring detects the
   loss and automatic recovery preserves the relay URL, endpoint generation,
   serving daemon, token and chat. Polling is accelerated for this test; the
   production two-failure threshold and recovery implementation are unchanged.
4. Promote and kill Runtime through Desktop's public methods, reconnect, and
   verify chat preservation.
5. Refuse a session for a different user, then recover with the correct session.
   Credentials must not appear in Desktop's persisted store.

The synthetic auth service replaces the hosted session validation endpoint;
no real account token or hosted login is used. Workspace and auth HTTP requests
travel through the real SSH tunnel.

## Test setup corrections

The first broader run exposed two fixture mistakes rather than demonstrated
product regressions: the old process helper selected file auth instead of the
SQL store used by SSH staging, and the rebuild test omitted reauthentication.
A transport fault initially had periodic monitoring disabled; enabling it
exercises the actual recovery path and its failure threshold.

A later run also observed a transient `No module named encodings` from the
installed packaged interpreter. The files were present again on inspection;
the actor changing that environment was not established. The tests now use
private interpreter copies so external restores cannot change their dependencies
mid-run. This observation is not evidence of a lifecycle regression caused by
this branch.

## Scope and reproduction

See [the SSH acceptance test instructions](../../../apps/runtime/tests/ssh/README.md).
All remote tests use unique temporary profiles on the approved Linux host, real
processes, synthetic credentials and packaged Beta 27 dependencies. Release
identities are modeled; the changed CLI/settings are overlaid onto the private
environment. The provisioning check uses an isolated launcher fixture already
present on the host.

This does not validate a fresh PyApp download/install/update, hosted OAuth login,
rendered Desktop UI, native Windows SSH, or every host/network configuration.
The source test harness complements the earlier lifecycle suite; it does not
replace release-artifact acceptance. Retained source and log hashes are in
[ssh-acceptance-validation.json](ssh-acceptance-validation.json).
