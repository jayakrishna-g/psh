import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus, type CoreBusEvent } from '../../src/wire/index.js';
import { RuntimeController, AuthController } from '../../src/controllers/index.js';
import type { RuntimeCliAdapter, RuntimeCliInvokeResult, RuntimeCliStatus } from '../../src/node-runtime/runtime-cli.js';
import { AuthManager } from '../../src/auth/auth.js';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

function makeFakeAdapter(initial?: Partial<RuntimeCliStatus>): RuntimeCliAdapter & {
  ensureReadyCalls: number;
  restartCalls: number;
  stopCalls: number;
  freshInstallCalls: number;
  failNextEnsureReady: boolean;
} {
  const state: RuntimeCliStatus = {
    running: true,
    pid: 4242,
    port: 54321,
    lockPath: '/tmp/runtime.lock',
    version: '0.1.0',
    authToken: null,
    healthy: true,
    ...initial,
  };
  const adapter: RuntimeCliAdapter & {
    ensureReadyCalls: number;
    restartCalls: number;
    stopCalls: number;
    freshInstallCalls: number;
    failNextEnsureReady: boolean;
  } = {
    ensureReadyCalls: 0,
    restartCalls: 0,
    stopCalls: 0,
    freshInstallCalls: 0,
    failNextEnsureReady: false,
    async status(): Promise<RuntimeCliStatus> {
      return { ...state };
    },
    async ensureReady(): Promise<string> {
      adapter.ensureReadyCalls += 1;
      if (adapter.failNextEnsureReady) {
        adapter.failNextEnsureReady = false;
        throw new Error('boom');
      }
      return `http://127.0.0.1:${state.port}`;
    },
    async restart(): Promise<string> {
      adapter.restartCalls += 1;
      return `http://127.0.0.1:${state.port}`;
    },
    async freshInstallAndStart(): Promise<string> {
      adapter.freshInstallCalls += 1;
      return `http://127.0.0.1:${state.port}`;
    },
    async stop(): Promise<void> {
      adapter.stopCalls += 1;
    },
    async invoke(): Promise<RuntimeCliInvokeResult> {
      return { status: 0, stdout: '', stderr: '' };
    },
    authToken(): string | null {
      return state.authToken;
    },
    commandInfo() {
      return {
        mode: 'packaged' as const,
        command: 'cairnly-local-runtime',
        argsPrefix: [],
      };
    },
  };
  return adapter;
}

function recordEvents(bus: EventBus<CoreBusEvent>): CoreBusEvent[] {
  const seen: CoreBusEvent[] = [];
  bus.onAny((e) => seen.push(e));
  return seen;
}

// ---------------------------------------------------------------------------
// RuntimeController
// ---------------------------------------------------------------------------

test('RuntimeController.start publishes runtime.starting then runtime.ready', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const adapter = makeFakeAdapter();
  const controller = new RuntimeController({
    adapter,
    bus,
    healthPollIntervalMs: 0, // disable monitor for this test
  });

  const url = await controller.start();
  assert.equal(url, 'http://127.0.0.1:54321');
  assert.equal(controller.status, 'ready');
  assert.equal(controller.runtimeUrl, 'http://127.0.0.1:54321');
  assert.equal(controller.pid, 4242);
  assert.equal(controller.port, 54321);
  assert.equal(controller.version, '0.1.0');

  // Should publish starting and ready in order.
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['runtime.starting', 'runtime.ready']);
  const ready = seen[1] as Extract<CoreBusEvent, { type: 'runtime.ready' }>;
  assert.equal(ready.runtimeUrl, 'http://127.0.0.1:54321');
  assert.equal(ready.pid, 4242);
});

test('RuntimeController.start is idempotent when already ready', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const adapter = makeFakeAdapter();
  const controller = new RuntimeController({ adapter, bus, healthPollIntervalMs: 0 });

  await controller.start();
  await controller.start();
  await controller.start();
  assert.equal(adapter.ensureReadyCalls, 1);
});

test('RuntimeController.start publishes runtime.crashed on bootstrap failure', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const adapter = makeFakeAdapter();
  adapter.failNextEnsureReady = true;
  const controller = new RuntimeController({ adapter, bus, healthPollIntervalMs: 0 });

  await assert.rejects(() => controller.start(), /boom/);
  assert.equal(controller.status, 'crashed');
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['runtime.starting', 'runtime.crashed']);
});

test('RuntimeController.restart re-publishes ready and resets monitor', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const adapter = makeFakeAdapter();
  const controller = new RuntimeController({ adapter, bus, healthPollIntervalMs: 0 });

  await controller.start();
  seen.length = 0; // reset
  await controller.restart();
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['runtime.starting', 'runtime.ready']);
  assert.equal(adapter.restartCalls, 1);
});

test('RuntimeController.stop publishes runtime.stopped and stops monitor', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const adapter = makeFakeAdapter();
  const controller = new RuntimeController({ adapter, bus, healthPollIntervalMs: 0 });

  await controller.start();
  seen.length = 0;
  await controller.stop();
  assert.equal(controller.status, 'stopped');
  assert.equal(controller.runtimeUrl, null);
  assert.equal(adapter.stopCalls, 1);
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['runtime.stopped']);
});

test('RuntimeController.stop is a no-op when idle', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const adapter = makeFakeAdapter();
  const controller = new RuntimeController({ adapter, bus, healthPollIntervalMs: 0 });

  await controller.stop();
  assert.equal(seen.length, 0);
  assert.equal(adapter.stopCalls, 0);
});

test('RuntimeController health monitor: publishes unhealthy after threshold', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const adapter = makeFakeAdapter();
  // Stub fetch so /health calls return network failure.
  const fakeFetch = (async () => {
    throw new Error('connection refused');
  }) as unknown as typeof fetch;

  const controller = new RuntimeController({
    adapter,
    bus,
    healthPollIntervalMs: 0, // disable interval timer
    unhealthyThreshold: 3,
    fetchImpl: fakeFetch,
  });
  await controller.start();
  seen.length = 0;

  await controller.pollOnce();
  await controller.pollOnce();
  assert.equal(controller.status, 'ready'); // not yet at threshold
  assert.equal(seen.length, 0);

  await controller.pollOnce();
  assert.equal(controller.status, 'unhealthy');
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['runtime.unhealthy']);
});

test('RuntimeController health monitor: recovery republishes ready', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const adapter = makeFakeAdapter();

  let healthOk = false;
  const fakeFetch = (async () => {
    if (healthOk) {
      return new Response(JSON.stringify({ ok: true, version: '0.1.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('down');
  }) as unknown as typeof fetch;

  const controller = new RuntimeController({
    adapter,
    bus,
    healthPollIntervalMs: 0,
    unhealthyThreshold: 1,
    fetchImpl: fakeFetch,
  });
  await controller.start();
  seen.length = 0;

  await controller.pollOnce();
  assert.equal(controller.status, 'unhealthy');
  healthOk = true;
  await controller.pollOnce();
  assert.equal(controller.status, 'ready');
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['runtime.unhealthy', 'runtime.ready']);
});

// ---------------------------------------------------------------------------
// AuthController
// ---------------------------------------------------------------------------

class FakeAuthManager extends AuthManager {
  hydrateResult: 'logged_in' | 'logged_out' = 'logged_out';
  beginResult: 'authenticated' | 'browser' = 'browser';
  pollResult: 'authenticated' | 'timeout' = 'authenticated';

  // Type-safe overrides — match the parent signature exactly.
  override async beginLogin(_runtimeUrl: string) {
    if (this.beginResult === 'authenticated') {
      return {
        status: 'already_authenticated' as const,
        user: { id: 'u1', username: 'tester' },
      };
    }
    return { status: 'browser_required' as const, authUrl: 'https://login.example' };
  }

  override async waitForAuthentication(_runtimeUrl: string) {
    if (this.pollResult === 'authenticated') {
      return {
        status: 'authenticated' as const,
        user: { id: 'u1', username: 'tester' },
      };
    }
    return { status: 'timeout' as const };
  }

  override async logout(_runtimeUrl: string): Promise<void> {
    /* no-op */
  }
}

test('AuthController.beginLogin publishes auth.login_started when browser is required', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const fake = new FakeAuthManager();
  fake.beginResult = 'browser';
  const controller = new AuthController({ bus, authManager: fake });

  const result = await controller.beginLogin('http://x');
  assert.equal(result.status, 'browser_required');
  assert.equal(controller.state.status, 'logging_in');
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['auth.login_started']);
});

test('AuthController.beginLogin publishes auth.logged_in when already authenticated', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const fake = new FakeAuthManager();
  fake.beginResult = 'authenticated';
  const controller = new AuthController({ bus, authManager: fake });

  await controller.beginLogin('http://x');
  assert.equal(controller.state.status, 'logged_in');
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['auth.logged_in']);
});

test('AuthController.waitForLogin publishes auth.logged_in on success', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const fake = new FakeAuthManager();
  const controller = new AuthController({ bus, authManager: fake });

  await controller.waitForLogin('http://x');
  assert.equal(controller.state.status, 'logged_in');
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['auth.logged_in']);
});

test('AuthController.waitForLogin publishes auth.error on timeout', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const fake = new FakeAuthManager();
  fake.pollResult = 'timeout';
  const controller = new AuthController({ bus, authManager: fake });

  await controller.waitForLogin('http://x');
  assert.equal(controller.state.status, 'logged_out');
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['auth.error']);
});

test('AuthController.logout always publishes auth.logged_out', async () => {
  const bus = new EventBus<CoreBusEvent>();
  const seen = recordEvents(bus);
  const fake = new FakeAuthManager();
  const controller = new AuthController({ bus, authManager: fake });

  await controller.logout('http://x');
  assert.equal(controller.state.status, 'logged_out');
  const types = seen.map((e) => e.type);
  assert.deepEqual(types, ['auth.logged_out']);
});
