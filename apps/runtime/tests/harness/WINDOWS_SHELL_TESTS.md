# Windows shell regression gate (MR !627)

The gate tests `SandboxedLocalBackend` foreground, background, and synchronous
execution. It checks actual output, files, commits, and child-process state;
exit code zero alone is insufficient.

From the repository root on Windows, with Git and uv installed:

```powershell
uv run --project apps/runtime --frozen python scripts/test-runtime-shell.py --require-windows --junitxml windows-shell-results.xml
```

`--require-windows` rejects non-Windows Python. Use the actual Windows host,
not a POSIX process with a patched platform string. The runner prints the
platform/Python version, verbose test names, skip reasons, and slowest cases.
Windows PowerShell invocation is skipped explicitly if powershell.exe is absent.
Git and taskkill are required rather than silently omitted.

The runner sets isolated Runtime home/data/log paths and a temporary pytest
workspace whose path contains spaces. Tests do not launch or stop installed Cairnly
daemons, read real credentials, or make hosted requests. Cleanup targets only
synthetic test processes. The optional JUnit report survives temporary cleanup.
Run this from a separate checkout when validating over SSH.

Root `make test` invokes this same gate through `make
test-runtime-shell`. On macOS/Linux, the 77 native Windows cases are explicitly
skipped; that result is not native Windows validation.

| Boundary | Coverage |
| --- | --- |
| Original quoting failure | Quoted `python -c` must print `2`; quoted Git message must create a commit |
| Arguments and paths | Spaces, Unicode, empty arguments, trailing backslashes, literal quotes, quoted metacharacters |
| Shell syntax | Built-ins, groups, caret escaping, pipes, `&&`/`||`, nested cmd, quoted redirection |
| Other launch targets | `.cmd`, `.bat`, explicit Windows PowerShell, command paths containing spaces |
| Environment | Runtime identity scrubbing, ordinary-variable inheritance and expansion, ignored Unix SHELL hint |
| Shell resolution | Missing ComSpec uses SystemRoot fallback; custom ComSpec path contains spaces |
| Results and I/O | Missing command, nonzero exit, stdin EOF, merged stdout/stderr ordering, UTF-8, large output |
| Process ownership | Foreground/sync deadline, async cancellation, background kill/kill-all remove descendants while an unrelated sibling survives |
| Turn stream ownership | Sync worker calls return final output without publishing to the inherited turn stream; bindings restore on success/failure and async live updates still work |
| Dependency changes | Installed upstream methods using shell construction or process spawning must have explicit Runtime overrides |

Native validation on 2026-09-14: Windows 10 Pro 22H2 (build 19045), x64,
Python 3.12.14, Git 2.55.0.windows.5, and Windows PowerShell 5.1:

- **113 passed, 1 skipped** in 20.49 seconds. The only skip is the POSIX signal
  test; all 77 native Windows cases ran and passed.
- The three reported environment-probe cases fail with backend `6994dd0f8`
  and pass with the quoting fix. The fixed backend was restored and its SHA256
  verified after the comparison.
- The first native run exposed a test-helper assumption: completed background
  processes can still have unread output pages. The helper now drains until
  the completed shell has no remaining output; no Runtime output change was
  needed.
- The updated local macOS gate passes 37 cases and skips 77 native cases.

These results cover this MR's shell execution surface, not every Windows
Runtime, installer, SSH-bootstrap, or daemon-upgrade behavior.

Review follow-up on 2026-09-14: the expanded gate passes **116 cases with one
POSIX-only skip on Windows** (25.94 seconds), and **40 cases with 77 native
Windows skips on macOS**. Both new stream-binding regressions failed before
the fix. A simulated fourth upstream shell method also makes the dependency
guard fail. The tests remain part of the existing root `make test` shell gate;
native Windows CI scheduling remains a separate follow-up.

Native validation on 2026-10-08 (background-first shells and Windows job
objects): Windows 11 build 26200, x64, Python 3.12.14 from the Cairnly-managed
toolchain, uv 0.11.11, Git 2.53.0:

- **302 passed, 6 skipped, 0 failed** (308 cases), on two consecutive runs. The
  skips are POSIX-only cases. The job-object cases ran natively, including a
  grandchild whose parent already exited being stopped. (This run used
  kill-on-close jobs; the next run replaced that with POSIX parity.)
- The same gate at the pre-change commit `244ae8102` reported 22 failures. 20
  were tests that assumed POSIX commands or LF output; they now use Python
  probes and normalize CRLF. The other two were real: stopping a handed-off
  shell blocked the Runtime loop on Windows. Both pass on the managed-shell
  backend.
- A shared append-only marker file lost a concurrent start on Windows (appends
  are not atomic across processes there); the job script now writes one
  marker file per process.
- Upstream hashline `read_file` returns `line\r` for CRLF files on Windows. The
  approval test now writes an LF file; the CRLF behaviour belongs to the file
  tools still provided by `pydantic-ai-backend`. (Since 2026-10-18 the file
  tools are the Runtime's own, hashline is gone, and CRLF/lone-CR preservation
  is covered on every OS by `tests/harness/test_local_files.py`.)

Native validation on 2026-10-09 (review fixes, Windows matching POSIX), same
host and toolchain:

- **305 passed, 7 skipped, 0 failed** (312 cases), on two consecutive runs. The
  skips are POSIX-only cases.
- Jobs now only stop a running shell, like a POSIX process group. A stop still
  reaches a grandchild whose parent already exited. What a finished command
  left running survives chat teardown and a Runtime crash, as it would on
  macOS or Linux. Those two cases now live in `test_managed_shell.py`
  (`test_what_a_finished_command_left_running_survives_chat_teardown`,
  `test_a_runtime_crash_leaves_what_a_finished_command_started`) and run with
  real processes on every platform.
- The local macOS gate passes 232 cases and skips 80 native Windows cases.
