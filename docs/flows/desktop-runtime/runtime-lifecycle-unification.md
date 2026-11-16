# One Runtime lifecycle for local and SSH clients

After the SSH upgrade fix, `remote-up` still duplicated discovery, spawning and
readiness polling. A temporarily unhealthy daemon failed immediately over SSH;
an owner replacement during readiness could publish an obsolete endpoint.

`ensure`, `restart` and `remote-up` now use `_ensure_runtime` in
`local_runtime/cli/lifecycle.py`. The controller owns serialized handover, safe reuse,
authenticated launch, readiness, owner revalidation, and recovery. The separate
SSH startup loop is removed. The SSH command retains its seven-field success
response, failure output on stderr, diagnostics, and established authentication,
identity, and readiness error categories. A live but slow daemon is now awaited
until the supplied deadline; failures use the common controller's structured codes.

Both startup paths require a transport token and recheck PID, port, storage owner
and token after readiness. Automatic replacement refuses unknown/newer releases,
newer APIs and other variants. Verified older releases in the same channel, or
an older API of the same release and variant, remain eligible subject to the
existing ownership and shutdown checks. An explicit restart still requires
verified ownership. No replacement starts after the startup deadline expires.

Desktop retains installation, SSH credential transport and tunneling. Runtime's
legacy auth-staging compatibility bridge and direct foreground/detached `serve`
commands remain available. Storage formats and migration policy are unchanged.

## Verification

The first run of the new public-command regressions had **10 failures and 8
passes** before the refactor. They cover transient health recovery, disappearance
and replacement during readiness, token rotation, competing ownership, missing
transport credentials and unsafe identity adoption. Those cases pass after the
refactor; further tests cover permitted older-owner replacement and preservation
of terminal readiness failures.

Final macOS checks:

- **194** Runtime CLI, settings, upgrade and controller tests passed.
- **12** real-process lifecycle tests passed: mixed `ensure`/`remote-up` races,
  single storage authority, same-instance reuse, peer refusal, legacy and
  lease-aware upgrades, stale PID retirement, failed-worker recovery, explicit
  restart, crash recovery, and cancellation-resistant shutdown.
- **61** Runtime CLI adapter/supervisor tests passed, including two opt-in real
  Node → CLI → ASGI lifecycle tests with development reload enabled and disabled.
  These verify auth, monitor recovery, token rotation and chat preservation.
- **54** Desktop SSH bootstrap, service lifecycle, connection state and failure
  copy tests passed.
- Changed Python files passed Ruff; the diff passed whitespace checks.

With the user's existing approval, two isolated real-process scenarios also
passed on the affected Linux SSH host using its packaged Beta 27 Python and
dependencies with the changed CLI/settings overlaid: mixed local/SSH lifecycle,
and Beta 23 → Beta 27 modeled upgrade followed by restart, crash recovery and
reconnect. Transcript bytes and the chat index row survived. A before/after
read-only check confirmed the installed Beta 23 daemon remained healthy with
the same PID; its installed files and real data were not changed.

A separate transport probe started an isolated daemon through a real SSH
command, closed that session, then reused it through another session. A real
loopback SSH tunnel returned readiness and an authenticated workspace API result;
the same API rejected requests without a token with HTTP 401. Restart rotated
the endpoint/token, another SSH connection adopted them, and final stop/status
confirmed the isolated daemon was stopped.

The Linux version identities are modeled with real processes and packaged
dependencies, not two historical installer artifacts. This does not establish
native Windows behavior, a new packaged Desktop build, a real hosted login,
installer/update behavior or final CI approval. The installed Beta still needs
a release containing this change.

Source hashes and local evidence log hashes are recorded in
[runtime-lifecycle-unification.json](runtime-lifecycle-unification.json).
