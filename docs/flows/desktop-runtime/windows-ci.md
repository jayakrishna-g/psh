# Native Windows Runtime tests from CI

The Linux/macOS CI coordinator can delegate the existing Runtime test groups to
a native Windows machine over SSH. Run this as a separate test job; it does not
build, sign, publish, or activate a release and is not added to root `make test`.

```sh
export CAIRNLY_CI_WINDOWS_TARGET=ci-user@windows-worker
export CAIRNLY_CI_WINDOWS_IDENTITY=/path/to/ci-ssh-key
export HARNESS_GIT_CHECKOUT_SHA=<full-commit-sha>
make ci-test-win
```

The coordinator needs Node 22+, Git, OpenSSH `ssh`/`scp`, and the selected commit
in its local repository. Provision the worker's verified host key in the CI
account's `known_hosts`; password prompts and unknown host keys fail the job.
Keep SSH credentials in CI secrets. The worker needs Windows OpenSSH Server,
PowerShell, `tar.exe`, Node 22+ with npm, Git, uv, and access to the package
registries. No administrator account is required by the test job. Provisioning
the SSH service is a machine-administration step.

The job creates a compressed archive of the exact commit (default `HEAD`), copies
it into a unique temporary directory on Windows, verifies its SHA-256, and
installs locked npm/Python dependencies.
It compiles runtime-bindings, then invokes
`scripts/run-runtime-tests.mjs` with four workers by default. Process,
installation and reconnect suites retain the runner's serial scheduling.
The helper scripts are taken from the coordinator checkout; in CI that checkout
must match `HARNESS_GIT_CHECKOUT_SHA`. Local uncommitted source changes are not
included in the archive.

| Variable | Default / purpose |
| --- | --- |
| `CAIRNLY_CI_WINDOWS_TARGET` | Required `user@host` or SSH config alias |
| `CAIRNLY_CI_WINDOWS_IDENTITY` | Optional key path; SSH agent/config also works |
| `CAIRNLY_CI_WINDOWS_NODE` | `node`; may be an absolute worker executable path |
| `CAIRNLY_CI_WINDOWS_TOOLCHAIN_PATH` | Optional Windows PATH prefix, separated with semicolons, for portable Node/Git/uv |
| `CAIRNLY_CI_WINDOWS_WORK_ROOT` | Worker's temporary directory; an existing short ASCII path such as `C:/tmp` is useful |
| `CAIRNLY_CI_WINDOWS_GROUPS` | `all`; comma-separated existing runner groups, e.g. `runner,python,process,installation,reconnect,reconnect-stall` |
| `RUNTIME_TEST_WORKERS` | `4`, bounded to 1–32 |
| `CAIRNLY_CI_WINDOWS_TIMEOUT_MINUTES` | `180`, bounded to 1–360; worker deadline covers setup and tests |
| `CAIRNLY_CI_WINDOWS_REPORT_DIR` | `artifacts/test-results/windows/<run-id>`; relative paths are repository-relative |

Collect `artifacts/test-results/windows/**` as CI artifacts even
when the job fails. Import the group's XML files as JUnit reports. Output is
streamed to the CI console and retained in per-step/group logs. The coordinator
retrieves reports after a failing or interrupted test command; unavailable or
incomplete reports also fail CI. It removes successful job directories only
after retrieving a matching completed report. Failed or interrupted directories
are retained and printed for investigation. If SSH disconnects, the worker's
own deadline still bounds its test process tree; the CI coordinator cannot
claim immediate remote cancellation when the connection is lost.

Each job uses separate source, dependencies, Runtime data, authentication and
temporary paths, and clears inherited Runtime/PyApp overrides. Existing user
daemons are not test fixtures.
Serialize jobs per Windows worker in CI to avoid several four-worker suites
competing for the same machine. Retained failed directories need periodic
cleanup after their processes have stopped and their diagnostics are collected.
Give the CI job at least ten minutes beyond the configured worker deadline for
SSH setup and report collection.

The default runner covers Runtime lifecycle, ownership/upgrade, persistence,
API/event contracts, source-based installation flows, reconnect and Desktop
contracts. Native Electron/UI tests and external SSH acceptance keep their
existing opt-in skips. This target does not prove a packaged installer,
auto-update, a real LLM response, or every service in root `make test`. Real
release-artifact validation belongs in a downstream test job supplied with the
artifact built from that same commit.

## Validation

On 2026-09-16, the new SSH orchestration ran a fresh checkout of
`c22afb762832e774e08f9cb95673468e1db33395` on native Windows x64. Locked npm/Python
installation and both TypeScript builds passed. The runner group passed 19
checks, process lifecycle passed 3, and installation/user flows passed 5.
Reports were retrieved and the successful worker directory was removed.
An intentional unknown-group run separately verified compressed source transfer,
checksum validation, nonzero CI status, report retrieval and diagnostic retention.
The local macOS runner group passed 26 checks, including the 7 new orchestration
regressions. The complete default `all` selection was not rerun in this validation.

Local evidence is under `artifacts/test-results/` in
`windows-ci-ssh-validation`, `windows-ci-failure-validation` and
`windows-ci-local-runner`. The orchestration scripts used the current working
tree; the uploaded test source was the exact commit above.
