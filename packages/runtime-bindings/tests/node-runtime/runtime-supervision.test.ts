import assert from 'node:assert/strict';
import test from 'node:test';

import { BackoffPolicy } from '../../src/runtime-supervision/backoff-policy.js';
import { RuntimeProbe } from '../../src/runtime-supervision/runtime-probe.js';
import {
  RuntimeSupervisor,
  type RuntimeSupervisorIssue,
} from '../../src/runtime-supervision/runtime-supervisor.js';
import type { RuntimeConnectivityRecheck, RuntimeProbeSnapshot } from '../../src/runtime-supervision/runtime-probe.js';
import type {
  RuntimeConnectivityFacts,
  RuntimeConnectivityStatus,
} from '../../src/runtime-supervision/connectivity.js';
import type { RuntimeCliAdapter, RuntimeCliInvokeResult, RuntimeCliStatus } from '../../src/node-runtime/runtime-cli.js';

test('BackoffPolicy applies jitter, resets, and opens the circuit', () => {
  const policy = new BackoffPolicy({
    delaysMs: [100, 200],
    maxFailures: 3,
    windowMs: 60_000,
    jitterRatio: 0.5,
    random: () => 0.5,
  });

  assert.deepEqual(policy.recordFailure(1_000), {
    attempt: 1,
    delayMs: 125,
    circuitOpen: false,
    nextRetryAt: 1_125,
  });
  assert.equal(policy.recordFailure(1_100).delayMs, 250);
  assert.equal(policy.recordFailure(1_200).circuitOpen, true);
  policy.reset();
  assert.equal(policy.failureCount(), 0);
});

test('RuntimeProbe preserves structured ready failures', async () => {
  const probe = new RuntimeProbe(adapter(status({ running: true, port: 6123 })), async (url) => {
    if (String(url).endsWith('/health')) return new Response('{}', { status: 200 });
    return new Response(JSON.stringify({
      code: 'db_unavailable',
      message: 'Database is not open yet.',
      request_id: 'req_ready_123',
      details: { step: 'session_manager' },
    }), {
      status: 503,
      headers: { 'X-Request-ID': 'req_header' },
    });
  });

  const result = await probe.snapshot();

  assert.equal(result.running, true);
  assert.equal(result.healthOk, true);
  assert.equal(result.readyOk, false);
  assert.equal(result.readyFailure?.status, 503);
  assert.equal(result.readyFailure?.code, 'db_unavailable');
  assert.equal(result.readyFailure?.message, 'Database is not open yet.');
  assert.equal(result.readyFailure?.requestId, 'req_ready_123');
  assert.deepEqual(result.readyFailure?.details, { step: 'session_manager' });
});

test('RuntimeProbe uses managed CLI readiness and connectivity without a second HTTP decision', async () => {
  const managedAdapter = adapter(status({
    running: true, port: 7123, healthy: true, ready: false, version: '1.2.3',
    readyError: { error: 'migration_failed_terminal', message: 'Migration failed', request_id: 'req-1', details: { step: 3 } },
    gatewayReachable: false,
    connectivity: { observed: wireFacts({ gateway_reachable: false }), effective: wireFacts({ gateway_reachable: false }) },
  }));
  managedAdapter.commandInfo = () => ({ mode: 'packaged', command: '/isolated/runtime', argsPrefix: [] });
  const probe = new RuntimeProbe(managedAdapter, async () => { throw new Error('Managed status must not perform HTTP probes'); });
  const result = await probe.snapshot('http://127.0.0.1:6123');
  assert.equal(result.runtimeUrl, 'http://127.0.0.1:7123', 'CLI endpoint replaces a stale hint');
  assert.equal(result.healthOk, true);
  assert.equal(result.readyOk, false);
  assert.equal(result.readyFailure?.code, 'migration_failed_terminal');
  assert.equal(result.readyFailure?.requestId, 'req-1');
  assert.deepEqual(result.readyFailure?.details, { step: 3 });
  assert.equal(result.gatewayReachable, false);
  assert.equal(result.connectivity?.effective.gatewayReachable, false);
  assert.equal(result.runtimeVersion, '1.2.3');
});

test('RuntimeProbe threads gateway reachability and runtime version from health', async () => {
  const probe = new RuntimeProbe(adapter(status({ running: true, port: 6123 })), async (url) => {
    if (String(url).endsWith('/health')) {
      return new Response(JSON.stringify({
        ok: true,
        gateway_reachable: false,
        connectivity: {
          observed: wireFacts({
            gateway_reachable: false,
            reasons: { gateway_reachable: 'socket_forbidden' },
          }),
          effective: wireFacts({
            gateway_reachable: false,
            reasons: { gateway_reachable: 'socket_forbidden' },
          }),
        },
        version: '1.2.3',
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ready: true }), { status: 200 });
  });

  const result = await probe.snapshot();

  assert.equal(result.healthOk, true);
  assert.equal(result.readyOk, true);
  assert.equal(result.gatewayReachable, false);
  assert.equal(result.connectivity?.effective.authReachable, true);
  assert.equal(result.connectivity?.effective.gatewayReachable, false);
  assert.equal(result.connectivity?.effective.reasons.gateway_reachable, 'socket_forbidden');
  assert.equal(result.runtimeVersion, '1.2.3');
});

test('RuntimeProbe keeps gateway reachability null for older health responses', async () => {
  const probe = new RuntimeProbe(adapter(status({ running: true, port: 6123 })), async (url) => {
    if (String(url).endsWith('/health')) {
      return new Response(JSON.stringify({ ok: true, version: '1.2.3' }), { status: 200 });
    }
    return new Response(JSON.stringify({ ready: true }), { status: 200 });
  });

  const result = await probe.snapshot();

  assert.equal(result.healthOk, true);
  assert.equal(result.gatewayReachable, null);
  assert.equal(result.runtimeVersion, '1.2.3');
});

test('RuntimeProbe forces a fresh gateway check', async () => {
  const requests: Array<{ url: string; method: string }> = [];
  const probe = new RuntimeProbe(adapter(status({ running: true, port: 6123 })), async (url, init) => {
    requests.push({
      url: String(url),
      method: init?.method ?? 'GET',
    });
    return new Response(JSON.stringify({ gateway_reachable: true }), { status: 200 });
  });

  const reachable = await probe.recheckGateway('http://127.0.0.1:6123');

  assert.equal(reachable, true);
  assert.deepEqual(requests, [{
    url: 'http://127.0.0.1:6123/health/recheck',
    method: 'POST',
  }]);
});

test('RuntimeProbe returns structured connectivity from a forced check', async () => {
  const probe = new RuntimeProbe(adapter(status({ running: true, port: 6123 })), async () => (
    new Response(JSON.stringify({
      gateway_reachable: false,
      connectivity: {
        observed: wireFacts({
          network_link_available: false,
          internet_reachable: false,
          auth_reachable: false,
          gateway_reachable: false,
        }),
        effective: wireFacts({
          network_link_available: false,
          internet_reachable: false,
          auth_reachable: false,
          gateway_reachable: false,
        }),
      },
    }), { status: 200 })
  ));

  const result = await probe.recheckConnectivity('http://127.0.0.1:6123');

  assert.equal(result.gatewayReachable, false);
  assert.equal(result.connectivity?.effective.networkLinkAvailable, false);
  assert.equal(result.connectivity?.effective.internetReachable, false);
});

test('RuntimeSupervisor publishes a forced gateway recheck immediately', async () => {
  const states: Array<boolean | null> = [];
  const probe = {
    recheckGateway: async (_runtimeUrl: string): Promise<boolean> => true,
  } as RuntimeProbe;
  const supervisor = new RuntimeSupervisor({
    ensureRuntime: async () => { throw new Error('Unexpected automatic ensure'); },
    probe,
    pollIntervalMs: 60_000,
    restartRuntime: async () => 'http://127.0.0.1:6123',
    emitIssue: () => {},
    onStateChange: (state) => states.push(state.gatewayReachable),
  });

  try {
    supervisor.start('http://127.0.0.1:6123');
    const reachable = await supervisor.recheckGateway();

    assert.equal(reachable, true);
    assert.equal(supervisor.state().gatewayReachable, true);
    assert.equal(states.at(-1), true);
  } finally {
    supervisor.stop();
  }
});

test('RuntimeSupervisor ignores a stale gateway snapshot after a forced recheck', async () => {
  let releaseSnapshot: (() => void) | undefined;
  let markSnapshotStarted: (() => void) | undefined;
  const snapshotStarted = new Promise<void>((resolve) => {
    markSnapshotStarted = resolve;
  });
  const snapshotRelease = new Promise<void>((resolve) => {
    releaseSnapshot = resolve;
  });
  const states: Array<boolean | null> = [];
  const probe = {
    snapshot: async () => {
      markSnapshotStarted?.();
      await snapshotRelease;
      return snapshot({
        running: true,
        healthOk: true,
        readyOk: true,
        gatewayReachable: false,
        connectivity: connectivityStatus({
          gatewayReachable: false,
          reasons: { gateway_reachable: 'timeout' },
        }),
      });
    },
    recheckConnectivity: async (_runtimeUrl: string): Promise<RuntimeConnectivityRecheck> => ({
      gatewayReachable: true,
      connectivity: connectivityStatus({ gatewayReachable: true }),
    }),
  } as RuntimeProbe;
  const supervisor = new RuntimeSupervisor({
    ensureRuntime: async () => { throw new Error('Unexpected automatic ensure'); },
    probe,
    pollIntervalMs: 60_000,
    restartRuntime: async () => 'http://127.0.0.1:6123',
    emitIssue: () => {},
    onStateChange: (state) => states.push(state.gatewayReachable),
  });

  try {
    supervisor.start('http://127.0.0.1:6123');
    const poll = supervisor.pollOnce();
    await snapshotStarted;
    await supervisor.recheckGateway();
    releaseSnapshot?.();
    await poll;

    assert.equal(supervisor.state().gatewayReachable, true);
    assert.equal(supervisor.state().connectivity?.effective.gatewayReachable, true);
    assert.deepEqual(states, [null, true]);
  } finally {
    supervisor.stop();
  }
});

test('RuntimeSupervisor ignores every field from a previous runtime process snapshot', async () => {
  let releaseSnapshot: (() => void) | undefined;
  let markSnapshotStarted: (() => void) | undefined;
  const snapshotStarted = new Promise<void>((resolve) => {
    markSnapshotStarted = resolve;
  });
  const snapshotRelease = new Promise<void>((resolve) => {
    releaseSnapshot = resolve;
  });
  const probe = {
    snapshot: async () => {
      markSnapshotStarted?.();
      await snapshotRelease;
      return snapshot({ running: false, healthOk: false, readyOk: false });
    },
  } as RuntimeProbe;
  const supervisor = new RuntimeSupervisor({
    ensureRuntime: async () => { throw new Error('Unexpected automatic ensure'); },
    probe,
    pollIntervalMs: 60_000,
    restartRuntime: async () => 'http://127.0.0.1:7002',
    emitIssue: () => {},
  });

  try {
    supervisor.start('http://127.0.0.1:7001');
    const poll = supervisor.pollOnce();
    await snapshotStarted;
    supervisor.start('http://127.0.0.1:7002');
    releaseSnapshot?.();
    await poll;

    assert.equal(supervisor.state().runtimeUrl, 'http://127.0.0.1:7002');
    assert.equal(supervisor.state().status, 'monitoring');
    assert.equal(supervisor.state().lastReason, null);
  } finally {
    supervisor.stop();
  }
});


test('RuntimeSupervisor does not restart a live daemon after repeated probe failures', async () => {
  const unhealthy = snapshot({ running: true, healthOk: false, readyOk: false });
  const healthy = snapshot({ running: true, healthOk: true, readyOk: true });
  const snapshots = [unhealthy, unhealthy, healthy];
  const issues: RuntimeSupervisorIssue[] = [];
  const states: string[] = [];
  let restarts = 0;

  const supervisor = new RuntimeSupervisor({
    ensureRuntime: async () => { throw new Error('Unexpected automatic ensure'); },
    probe: {
      snapshot: async () => snapshots.shift() ?? healthy,
    } as RuntimeProbe,
    backoff: new BackoffPolicy({ delaysMs: [1], maxFailures: 5, jitterRatio: 0, random: () => 0 }),
    pollIntervalMs: 60_000,
    unhealthyThreshold: 2,
    restartRuntime: async () => {
      restarts += 1;
      return 'http://127.0.0.1:6123';
    },
    emitIssue: (issue) => issues.push(issue),
    onStateChange: (state) => states.push(state.status),
  });

  try {
    supervisor.start('http://127.0.0.1:6123');
    await supervisor.pollOnce();
    await supervisor.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(restarts, 0);
    assert.equal(supervisor.state().status, 'unhealthy');
    assert.equal(supervisor.state().restartAttempt, 0);
    assert.deepEqual(issues, []);
    assert(states.includes('unhealthy'));
    assert(!states.includes('restarting'));

    await supervisor.pollOnce();
    assert.equal(supervisor.state().status, 'monitoring');
  } finally {
    supervisor.stop();
  }
});

test('RuntimeSupervisor does not restart when runtime status cannot be determined', async () => {
  const issues: RuntimeSupervisorIssue[] = [];
  let restarts = 0;
  const supervisor = new RuntimeSupervisor({
    ensureRuntime: async () => { throw new Error('Unexpected automatic ensure'); },
    probe: {
      snapshot: async () => snapshot({
        running: false,
        healthOk: false,
        readyOk: false,
        error: new Error('status command timed out'),
      }),
    } as RuntimeProbe,
    backoff: new BackoffPolicy({ delaysMs: [1], maxFailures: 5, jitterRatio: 0, random: () => 0 }),
    pollIntervalMs: 60_000,
    unhealthyThreshold: 1,
    restartRuntime: async () => {
      restarts += 1;
      return 'http://127.0.0.1:6123';
    },
    emitIssue: (issue) => issues.push(issue),
  });

  try {
    supervisor.start('http://127.0.0.1:6123');
    await supervisor.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(restarts, 0);
    assert.equal(supervisor.state().status, 'unhealthy');
    assert.equal(supervisor.state().lastReason, 'status command timed out');
    assert.deepEqual(issues, []);
  } finally {
    supervisor.stop();
  }
});

test('RuntimeSupervisor asks the CLI to ensure readiness when the daemon is not running', async () => {
  const issues: RuntimeSupervisorIssue[] = [];
  const states: string[] = [];
  let restarts = 0;
  const supervisor = new RuntimeSupervisor({
    restartRuntime: async () => { throw new Error('Automatic recovery must not request restart'); },
    probe: {
      snapshot: async () => snapshot({ running: false, healthOk: false, readyOk: false }),
    } as RuntimeProbe,
    backoff: new BackoffPolicy({ delaysMs: [1], maxFailures: 5, jitterRatio: 0, random: () => 0 }),
    pollIntervalMs: 60_000,
    unhealthyThreshold: 1,
    ensureRuntime: async () => {
      restarts += 1;
      return 'http://127.0.0.1:6123';
    },
    emitIssue: (issue) => issues.push(issue),
    onStateChange: (state) => states.push(state.status),
  });

  try {
    supervisor.start('http://127.0.0.1:6123');
    await supervisor.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(restarts, 1);
    assert.deepEqual(issues, []);
    assert(states.includes('restarting'));
  } finally {
    supervisor.stop();
  }
});

test('RuntimeSupervisor does not surface automatic retry issues before attempt 10', async () => {
  const issues: RuntimeSupervisorIssue[] = [];
  let restarts = 0;
  const supervisor = new RuntimeSupervisor({
    restartRuntime: async () => { throw new Error('Automatic recovery must not request restart'); },
    probe: {
      snapshot: async () => snapshot({ running: false, healthOk: false, readyOk: false }),
    } as RuntimeProbe,
    backoff: new BackoffPolicy({ delaysMs: [1], maxFailures: 12, jitterRatio: 0, random: () => 0 }),
    pollIntervalMs: 60_000,
    unhealthyThreshold: 1,
    ensureRuntime: async () => {
      restarts += 1;
      return 'http://127.0.0.1:6123';
    },
    emitIssue: (issue) => issues.push(issue),
  });

  supervisor.start('http://127.0.0.1:6123');
  await supervisor.pollOnce();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(restarts, 1);
  assert.deepEqual(issues, []);
  supervisor.stop();
});

test('RuntimeSupervisor enters repair_required after bounded failed recoveries', async () => {
  const issues: RuntimeSupervisorIssue[] = [];
  const supervisor = new RuntimeSupervisor({
    restartRuntime: async () => { throw new Error('Automatic recovery must not request restart'); },
    probe: {
      snapshot: async () => snapshot({ running: false, healthOk: false, readyOk: false }),
    } as RuntimeProbe,
    backoff: new BackoffPolicy({ delaysMs: [1], maxFailures: 2, jitterRatio: 0, random: () => 0 }),
    pollIntervalMs: 60_000,
    unhealthyThreshold: 1,
    ensureRuntime: async () => {
      throw new Error('still broken');
    },
    emitIssue: (issue) => issues.push(issue),
  });

  supervisor.start('http://127.0.0.1:6123');
  await supervisor.pollOnce();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(supervisor.state().status, 'repair_required');
  assert(issues.some((issue) => issue.title === 'Runtime needs repair'));
  assert(!issues.some((issue) => issue.title === 'Runtime restart failed'));
  supervisor.stop();
});

test('RuntimeSupervisor offers only preservation-first repair and confirmed database rebuild for a migration failure', async () => {
  const issues: RuntimeSupervisorIssue[] = [];
  const supervisor = new RuntimeSupervisor({
    ensureRuntime: async () => { throw new Error('Unexpected automatic ensure'); },
    probe: {
      snapshot: async () => snapshot({
        running: true,
        healthOk: true,
        readyOk: false,
        readyFailure: {
          status: 503,
          code: 'migration_failed_terminal',
          message: 'Database migration failed; original database preserved.',
          requestId: null,
          details: { backup_path: '/tmp/cairnly.db.pre-migration.bak' },
        },
      }),
    } as RuntimeProbe,
    pollIntervalMs: 60_000,
    restartRuntime: async () => 'http://127.0.0.1:6123',
    emitIssue: (issue) => issues.push(issue),
  });

  try {
    supervisor.start('http://127.0.0.1:6123');
    await supervisor.pollOnce();

    assert.equal(supervisor.state().status, 'repair_required');
    assert.equal(issues.length, 1);
    assert.deepEqual(issues[0]?.actions, [
      'runtime.repair',
      'runtime.rebuildDatabase',
      'diagnostics.copy',
    ]);
    assert(!issues[0]?.actions.includes('app.reset'));
  } finally {
    supervisor.stop();
  }
});

test('RuntimeSupervisor surfaces manual restart failures', async () => {
  const issues: RuntimeSupervisorIssue[] = [];
  const supervisor = new RuntimeSupervisor({
    ensureRuntime: async () => { throw new Error('Unexpected automatic ensure'); },
    probe: {
      snapshot: async () => snapshot({ running: true, healthOk: true, readyOk: true }),
    } as RuntimeProbe,
    backoff: new BackoffPolicy({ delaysMs: [60_000], maxFailures: 5, jitterRatio: 0, random: () => 0 }),
    pollIntervalMs: 60_000,
    unhealthyThreshold: 1,
    restartRuntime: async () => {
      throw new Error('manual restart failed');
    },
    emitIssue: (issue) => issues.push(issue),
  });

  supervisor.start('http://127.0.0.1:6123');
  await supervisor.restartNow();

  assert(issues.some((issue) => (
    issue.title === 'Runtime restart failed'
    && issue.message === 'manual restart failed'
  )));
  supervisor.stop();
});

test('RuntimeSupervisor clears connectivity from the previous process during restart', async () => {
  const states: Array<RuntimeConnectivityStatus | null> = [];
  const supervisor = new RuntimeSupervisor({
    ensureRuntime: async () => { throw new Error('Unexpected automatic ensure'); },
    probe: {
      snapshot: async () => snapshot({
        running: true,
        healthOk: true,
        readyOk: true,
        gatewayReachable: false,
        connectivity: connectivityStatus({ gatewayReachable: false }),
      }),
    } as RuntimeProbe,
    pollIntervalMs: 60_000,
    restartRuntime: async () => 'http://127.0.0.1:6124',
    emitIssue: () => {},
    onStateChange: (state) => states.push(state.connectivity),
  });

  try {
    supervisor.start('http://127.0.0.1:6123');
    await supervisor.pollOnce();
    assert.equal(supervisor.state().connectivity?.effective.gatewayReachable, false);

    await supervisor.restartNow();

    assert.equal(supervisor.state().gatewayReachable, null);
    assert.equal(supervisor.state().connectivity, null);
    assert.equal(states.at(-1), null);
  } finally {
    supervisor.stop();
  }
});

test('RuntimeSupervisor publishes fresh connectivity when background recovery succeeds', async () => {
  const failed = snapshot({
    running: true,
    healthOk: true,
    readyOk: false,
    readyFailure: {
      status: 503,
      code: 'migration_failed_terminal',
      message: 'Database migration failed.',
      requestId: null,
      details: null,
    },
  });
  const recovered = snapshot({
    running: true,
    healthOk: true,
    readyOk: true,
    gatewayReachable: true,
    connectivity: connectivityStatus({ gatewayReachable: true }),
  });
  const snapshots = [failed, recovered];
  const supervisor = new RuntimeSupervisor({
    ensureRuntime: async () => { throw new Error('Unexpected automatic ensure'); },
    probe: {
      snapshot: async () => snapshots.shift() ?? recovered,
    } as RuntimeProbe,
    pollIntervalMs: 60_000,
    restartRuntime: async () => 'http://127.0.0.1:6123',
    emitIssue: () => {},
  });

  try {
    supervisor.start('http://127.0.0.1:6123');
    await supervisor.pollOnce();
    assert.equal(supervisor.state().status, 'repair_required');

    await supervisor.pollOnce();

    assert.equal(supervisor.state().status, 'monitoring');
    assert.equal(supervisor.state().gatewayReachable, true);
    assert.equal(supervisor.state().connectivity?.effective.gatewayReachable, true);
  } finally {
    supervisor.stop();
  }
});

function wireFacts(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    network_link_available: true,
    internet_reachable: true,
    auth_reachable: true,
    gateway_reachable: true,
    reasons: {},
    latency_ms: {},
    checked_at: '2026-08-23T00:00:00+00:00',
    ...overrides,
  };
}

function connectivityStatus(
  overrides: Partial<RuntimeConnectivityFacts> = {},
): RuntimeConnectivityStatus {
  const facts: RuntimeConnectivityFacts = {
    networkLinkAvailable: true,
    internetReachable: true,
    authReachable: true,
    gatewayReachable: true,
    reasons: {},
    latencyMs: {},
    checkedAt: '2026-08-23T00:00:00+00:00',
    ...overrides,
  };
  return { observed: facts, effective: facts };
}

function snapshot(overrides: Partial<RuntimeProbeSnapshot>): RuntimeProbeSnapshot {
  return {
    cli: null,
    running: false,
    runtimeUrl: 'http://127.0.0.1:6123',
    healthOk: false,
    readyOk: false,
    readyFailure: null,
    error: null,
    gatewayReachable: null,
    connectivity: null,
    runtimeVersion: null,
    ...overrides,
  };
}

function status(overrides: Partial<RuntimeCliStatus>): RuntimeCliStatus {
  return {
    running: false,
    pid: null,
    port: null,
    lockPath: null,
    version: null,
    authToken: null,
    healthy: false,
    ...overrides,
  };
}

function adapter(value: RuntimeCliStatus): RuntimeCliAdapter {
  return {
    status: async () => value,
    ensureReady: async () => 'http://127.0.0.1:6123',
    restart: async () => 'http://127.0.0.1:6123',
    freshInstallAndStart: async () => 'http://127.0.0.1:6123',
    stop: async () => {},
    invoke: async (): Promise<RuntimeCliInvokeResult> => ({ status: 0, stdout: '', stderr: '' }),
    authToken: () => null,
    commandInfo: () => ({ mode: 'packaged', command: 'attached:http://127.0.0.1:6123', argsPrefix: [] }),
  };
}
