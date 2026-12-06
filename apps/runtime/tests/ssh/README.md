# External SSH acceptance tests

These tests require explicit approval for an SSH host and are skipped by default.
They run real OpenSSH commands, private Runtime daemons, and a synthetic auth
service. They never use the installed daemon's database or an actual user session.

Set these variables for an approved Linux host with key authentication:

```sh
export CAIRNLY_RUN_SSH_E2E=1
export CAIRNLY_SSH_E2E_TARGET='user@approved-host'
export CAIRNLY_SSH_E2E_IDENTITY='/absolute/path/to/identity'
export CAIRNLY_SSH_E2E_REMOTE_PYTHON='/absolute/path/to/packaged/pyapp/bin/python'
# Optional explicit port, for example a disposable local SSH server.
export CAIRNLY_SSH_E2E_PORT=2222
```

The remote interpreter must have Runtime and SDK dependencies. The fixture
copies its environment into a unique `.cairnly-ssh-e2e-*` directory, then deploys
this checkout's complete Runtime and SDK packages, including resources and
migrations. This prevents another Desktop's PyApp restore from changing
interpreter files underneath a test and avoids mixing today's CLI with old
Runtime code. Only third-party dependencies come from the packaged environment.
Private startup checks verify the Runtime and SDK imports use the deployed
source. Test settings keep service calls on
loopback and use the production default SQL authentication store. The fixture
supplies its own synthetic mesh secret for auth validation; it does not require
the interpreter's packaged credentials or the user's signing configuration.

From `apps/runtime`, run:

```sh
python -m pytest -o addopts= tests/ssh/test_transport_e2e.py -v
```

The root CI gate also collects these five cases, reporting them as skipped when
the opt-in is absent. To use its isolation, verbose logs and JUnit reporting,
run from the repository root after setting the approved fixture variables:

```sh
node scripts/run-runtime-tests.mjs --group=ssh
```

Missing fixture variables or a missing local identity file fail before any SSH
connection. Reports are under `artifacts/test-results/runtime/`.

An explicit port is used for deployment, requests, Desktop connections and
cleanup. Without one, CLI fixtures preserve OpenSSH config alias settings;
the Desktop fixture uses port 22. Invalid ports fail before contacting a host.

From `apps/desktop`, run:

```sh
node --import tsx --test tests/ssh-runtime-e2e.test.mts
```

The Desktop test also needs the sibling Runtime fixture files, local Python 3,
Electron, and esbuild. It runs the production `SSHService`, bootstrap, tunnel,
health monitoring, relay, auth validation, and `WorkspaceManager` inside Electron
with private persistence. Its SSH identity symlink gives it a separate retained
session, so closing that session cannot disconnect another app's tunnel.
Only the health polling/retry delays are shortened; the production failure
threshold and recovery code remain active.

Coverage includes all public lifecycle CLI commands, malformed auth/watch input,
upgrading modeled release identities through separate SSH channels, concurrent
startup, explicit foreground/detached/reload serving, rebuild confirmation and
chat recovery, Desktop connect/disconnect/promote/kill, wrong-user refusal and
recovery, and actual SSH transport loss. Rebuild uses synthetic chats and explicit
confirmation; its test restages auth because SQL-only credentials intentionally
remain in the preserved database.

The Desktop case also authenticates/joins/reconnects with the actual bundled
chat WebSocket client, browses repeated nested directory names, saves and reads
a 1 MiB binary file, and stages it through the remote Git API. The CLI force-stop
case suspends only a birth-verified private fixture process, verifies that an
incorrect birth identity is refused, then confirms recovery preserves its chat.

The fixture records PIDs and process birth times for cleanup. It stops only its
own test processes. Logs and synthetic data remain under the unique test roots
for failure analysis. Both Python CLI and Electron cases remove their private
interpreter copy after process cleanup on completion.
Do not point these tests at a production data root or add real account tokens.

This is source/packaged-dependency acceptance testing, not a fresh installer,
artifact download/update, hosted OAuth login, rendered Desktop UI, Windows SSH,
or every SSH server/network configuration. Those require their own acceptance
runs. The normal test suites do not contact a host unless explicitly opted in.
