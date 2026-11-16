# SSH Runtime upgrade regression

This records the upgrade fix in `36a4eb854`. The subsequent
[lifecycle unification](runtime-lifecycle-unification.md) replaces SSH's separate
startup loop with the local controller and records fresh validation.

The installed Desktop and remote launcher were `26.909.0-beta.27`, while the
remote `/health` and launch record still identified `26.909.0-beta.23`. Desktop's
connection log reported `runtime_identity_mismatch` after successful auth staging.
The renderer incorrectly mapped that error to the newer-data update message.

## Cause and fix

Lease-aware `stage-auth` correctly updated the old serving owner's credential and
cache, then skipped the legacy replacement branch. SSH `remote-up` did not run
the upgrade preparation used by local `ensure`, so each retry rejected the same
old owner. The shipped SSH record had no Desktop client ID or UID, which also
required an explicit, narrow ownership rule in the shared handover code.

`remote-up` now serializes with Runtime's other control commands and runs the
shared `_prepare_runtime_upgrade` before startup. A default instance without
client IDs is eligible only when its canonical database, explicit user scope,
lease-aware record, and both versioned instance fingerprints match. Existing
same-channel, strictly-older-release, process-identity and storage-owner checks
still apply. Other clients, unknown paths, downgrades and denied shutdown remain
failures; they do not authorize a second writer. An exhausted handover deadline
does not launch another worker.

SSH workers use the invoking CLI's interpreter, with serving identity checked
before adoption. Desktop's English and Chinese copy distinguishes a daemon
identity mismatch from `runtime_too_old_for_data`; genuine data compatibility
failures still request an update.

## Verification

- The new `tests/runtime/test_ssh_upgrade_e2e.py` failed before the fix with the
  same `runtime_identity_mismatch`, after successful `stage-auth`.
- Final focused Runtime CLI, settings, upgrade and SSH E2E run: **166 passed**.
- Broader real-process lifecycle run: **12 passed**, including SSH upgrade,
  legacy and lease-aware handover, failed-worker recovery, reused PIDs,
  concurrent ensure/restart/stop, and cancellation-resistant shutdown. The SSH
  case overlaps the focused run.
- Desktop SSH bootstrap, service lifecycle, connection state and localized
  failure-copy tests: **54 passed**.
- Runtime-bindings, client-core and Desktop production compilation passed.
- Changed Python Ruff checks and whitespace checks passed.

With explicit user approval, the same SSH reproduction was also run in isolated
temporary directories on the affected Linux host, using its packaged Beta 27
Python environment. Baseline Runtime CLI/settings source reproduced the error;
the final changed source passed. Version overrides model Beta 23 and Beta 27;
this is a real-process test with packaged dependencies, not installation of two
historical release artifacts. It verifies old-owner exit, token rotation, an
unchanged transcript, a preserved chat index row, reconnect reuse, and stop.
The original installed daemon and real user data were not modified.

Source hashes and retained local log references are in
[the evidence file](ssh-upgrade-validation.json). This does not establish a new
packaged release, installer/update validation, Windows coverage, or final CI
approval. The fix must be included in a new Beta build to reach installed users.
