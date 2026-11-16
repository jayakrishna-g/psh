import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus, type CoreBusEvent } from '../../src/wire/index.js';

test('EventBus delivers typed events to typed handlers', () => {
  const bus = new EventBus();
  const seen: string[] = [];

  bus.on('runtime.ready', (event) => {
    // Type narrowing — these fields exist only on runtime.ready
    seen.push(`ready:${event.runtimeUrl}:${event.port}`);
  });
  bus.on('runtime.unhealthy', (event) => {
    seen.push(`unhealthy:${event.reason}`);
  });

  bus.publish({
    type: 'runtime.ready',
    runtimeUrl: 'http://127.0.0.1:54321',
    pid: 999,
    port: 54321,
    version: '0.1.0',
  });
  bus.publish({ type: 'runtime.unhealthy', runtimeUrl: 'http://127.0.0.1:54321', reason: 'timeout' });

  assert.deepEqual(seen, ['ready:http://127.0.0.1:54321:54321', 'unhealthy:timeout']);
});

test('EventBus only fans out matching event types', () => {
  const bus = new EventBus();
  let calls = 0;
  bus.on('runtime.ready', () => {
    calls++;
  });
  bus.publish({ type: 'runtime.starting' });
  bus.publish({ type: 'runtime.crashed', pid: 1, exitCode: 1 });
  assert.equal(calls, 0);
  bus.publish({
    type: 'runtime.ready',
    runtimeUrl: 'x',
    pid: 1,
    port: 1,
    version: '0',
  });
  assert.equal(calls, 1);
});

test('EventBus.onAny receives every event', () => {
  const bus = new EventBus();
  const seen: CoreBusEvent['type'][] = [];
  bus.onAny((e) => seen.push(e.type));
  bus.publish({ type: 'runtime.starting' });
  bus.publish({ type: 'auth.logged_out' });
  assert.deepEqual(seen, ['runtime.starting', 'auth.logged_out']);
});

test('EventBus unsubscribe stops delivery', () => {
  const bus = new EventBus();
  let calls = 0;
  const off = bus.on('runtime.starting', () => {
    calls++;
  });
  bus.publish({ type: 'runtime.starting' });
  off();
  bus.publish({ type: 'runtime.starting' });
  assert.equal(calls, 1);
  assert.equal(bus.size(), 0);
});

test('EventBus isolates handler exceptions', () => {
  const bus = new EventBus();
  let secondCalled = false;
  // Silence the error log for this test
  const originalError = console.error;
  console.error = () => {};
  try {
    bus.on('runtime.starting', () => {
      throw new Error('boom');
    });
    bus.on('runtime.starting', () => {
      secondCalled = true;
    });
    bus.publish({ type: 'runtime.starting' });
  } finally {
    console.error = originalError;
  }
  assert.equal(secondCalled, true);
});

test('EventBus is extensible — clients can union their own events with CoreBusEvent', () => {
  // This is the pattern desktop-client/main/desktop-bus.ts will use:
  // extend CoreBusEvent with desktop-only events (workspace switching, tunnels).
  type DesktopBusEvent =
    | CoreBusEvent
    | { type: 'workspace.activated'; workspaceId: string; runtimeUrl: string }
    | { type: 'tunnel.connected'; workspaceId: string; localPort: number };

  const bus = new EventBus<DesktopBusEvent>();
  const seen: string[] = [];

  // Core events still work
  bus.on('runtime.ready', (event) => {
    seen.push(`core:${event.runtimeUrl}`);
  });
  // Desktop-only events compile and dispatch correctly
  bus.on('workspace.activated', (event) => {
    seen.push(`desktop:ws:${event.workspaceId}`);
  });
  bus.on('tunnel.connected', (event) => {
    seen.push(`desktop:tn:${event.localPort}`);
  });

  bus.publish({
    type: 'runtime.ready',
    runtimeUrl: 'http://x',
    pid: 1,
    port: 1,
    version: '0',
  });
  bus.publish({ type: 'workspace.activated', workspaceId: 'ws-1', runtimeUrl: 'http://x' });
  bus.publish({ type: 'tunnel.connected', workspaceId: 'ws-1', localPort: 54321 });

  assert.deepEqual(seen, ['core:http://x', 'desktop:ws:ws-1', 'desktop:tn:54321']);
});
