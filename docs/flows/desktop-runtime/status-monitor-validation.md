# Runtime status monitor validation — September 9, 2026

The repeated CLI startup cost identified in review is fixed. Runtime keeps
ownership and health decisions; the shared Node adapter only exchanges status
requests with one persistent CLI process. Source hashes and raw measurements are
in [the evidence file](status-monitor-validation.json).

These measurements and the original verification below describe `354f4dd7e`.
The original bindings run used Node 26.8.1; Node 22/23 exposed cancelled test
waits around deliberately unreferenced monitor processes; those were fixed with
subsequent green runs on Node 22.18.0 and 23.6.1. No new performance
measurement is claimed.

## Measured result

Measurements use the newly built Runtime wheel outside the source checkout,
with an isolated daemon and loopback service fixtures on macOS arm64.

| Measurement | Before | Final change |
| --- | ---: | ---: |
| CPU per status observation | 1,592.91 ms median | 2.04 ms mean |
| Status response latency | 1,642.44 ms median | 4.14 ms median |
| Interpreter launches for repeated polls | One per poll | One reusable monitor |
| Estimated core usage at five-second polling | 31.9% | 0.041% |

The final CPU figure is 12.25 ms accumulated across six fresh requests, separated
by five seconds. Monitor startup is separate: 246.43 ms wall / 239.14 ms CPU.
One-shot status also improves to 294.49 ms median CPU through lazy imports.
These are status-process measurements, not total application CPU or battery
measurements. The raw PyApp launcher was not measured.

A further 200-request check measured 1.52 ms mean CPU and 3.09 ms median response
latency. Monitor RSS changed from 57.38 to 57.61 MiB; daemon RSS changed from
222.89 to 223.11 MiB. This is a bounded stress check, not a long-duration soak.
EOF retired the monitor, the daemon remained available, and fixture shutdown
completed in both measurements.

## Behavior and regression coverage

- Heavy server, auth migration and rebuild imports load only for their commands.
- `status --watch --json` answers one empty stdin line with one fresh JSON line.
  It reuses one bounded HTTP client and closes it on EOF. There is no status cache.
- Concurrent readers share a pending response. Invalid output, excessive output,
  process death, and stalled responses fail within a bound; retries back off.
- Idle monitors do not keep their client alive. Explicit close/stop retires the
  monitor, and unused adapters retire it after two minutes.
- Daemon ownership remains in Runtime. A status response never adopts a token;
  `ensure` returns the endpoint and token for the host to adopt together.

The import regression failed before the fix. A separate HTTP transport regression
also failed before client reuse. The real process tests verify monitor reuse and
crash recovery, simultaneous ensure, competing-owner refusal, daemon restart,
forced crash, external token rotation, persisted chat bytes, ordered stop/ensure,
and repeated shutdown. They run with and without source reload.

| Verification | Result |
| --- | --- |
| Focused Python CLI/ownership/upgrade/shutdown suite | 169 passed |
| Complete runtime-bindings suite, real CLI opt-in enabled, Node 26.8.1 | 442 passed |
| Final monitor + real CLI rerun after HTTP client reuse | 9 passed; overlaps bindings |
| Complete client-core suite | 176 passed |
| Desktop lifecycle/auth plus native Electron auth and MCP | 36 passed |
| Reconnect, real Runtime and native Electron scenarios | 51 passed |
| All five desktop monorepo workspace builds | Passed |
| Final wheel login/private API/restart/persistence smoke | Passed |
| Changed Python lint and whitespace checks | Passed |

Tests ran in a clean copy of `f808aa9ea` with only this change overlaid. Unrelated
chat-capacity work was excluded and its 28 saved file hashes were unchanged.
The final HTTP reuse change was followed by the Python suite, real CLI lifecycle,
monitor tests, wheel smoke, and both measurements. The unchanged TypeScript and
Desktop suites were not repeated unnecessarily.

## Repeat the regression checks

Prepare the locked test environments, then run from the relevant package:

```sh
# apps/runtime
python -m pytest tests/cli tests/runtime/test_daemon_control_e2e.py tests/runtime/test_daemon_ownership_e2e.py tests/runtime/test_daemon_upgrade_e2e.py tests/runtime/test_daemon_shutdown_faults_e2e.py tests/runtime/test_storage_ownership.py

# packages/runtime-bindings
CAIRNLY_RUN_RUNTIME_CLI_E2E=1 npm test

# desktop
npm run test:reconnect
```

These checks run as tests; packaging does not invoke them. Final CI, native
Windows/Linux, PyApp extraction, and installed-app update validation remain
separate release gates. Earlier failures reproduced on master were outside this
change and were not claimed fixed.
