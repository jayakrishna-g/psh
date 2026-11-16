import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SSHTunnelManager,
  TunnelOperationRegistry,
} from '../src/main/ssh/tunnel-manager.ts';

test('disconnect invalidates a tunnel operation before it publishes a forward', () => {
  const operations = new TunnelOperationRegistry();
  const first = operations.begin('host-one');
  assert.equal(operations.isCurrent('host-one', first), true);

  operations.invalidate('host-one');
  assert.equal(operations.isCurrent('host-one', first), false);

  const second = operations.begin('host-one');
  const other = operations.begin('host-two');
  operations.invalidateAll();
  assert.equal(operations.isCurrent('host-one', second), false);
  assert.equal(operations.isCurrent('host-two', other), false);
});

test('disconnectAll waits for pending forward cleanup', async () => {
  let markUnlinkStarted!: () => void;
  const unlinkStarted = new Promise<void>((resolve) => {
    markUnlinkStarted = resolve;
  });
  let releaseUnlink!: () => void;
  const unlinkGate = new Promise<void>((resolve) => {
    releaseUnlink = resolve;
  });

  const manager = new SSHTunnelManager();
  const tunnelMap = (manager as unknown as {
    tunnels: Map<string, {
      id: string;
      closeForward: () => Promise<void>;
      localPort: number;
      host: string;
      user: string;
      sshPort: number;
      remotePort: number;
      sshTarget: string;
      state: 'connected';
    }>;
  }).tunnels;
  tunnelMap.set('password-tunnel', {
    id: 'password-tunnel',
    closeForward: async () => { markUnlinkStarted(); await unlinkGate; },
    localPort: 12345,
    host: 'remote.example',
    user: 'test',
    sshPort: 22,
    remotePort: 8000,
    sshTarget: 'test@remote.example',
    state: 'connected',
  });

  let disconnected = false;
  const pending = manager.disconnectAll().then(() => {
    disconnected = true;
  });

  await unlinkStarted;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(disconnected, false);

  releaseUnlink();
  await pending;
  assert.equal(disconnected, true);
});

test('health monitoring removes a stale tunnel and emits a disconnect event', async () => {
  const manager = new SSHTunnelManager({
    healthCheckIntervalMs: 0,
    healthFailureThreshold: 1,
    healthProbe: async () => {
      throw new Error('forward is no longer reachable');
    },
  });
  let killed = false;
  const tunnelMap = (manager as unknown as {
    tunnels: Map<string, {
      id: string;
      closeForward: () => Promise<void>;
      localPort: number;
      host: string;
      user: string;
      sshPort: number;
      remotePort: number;
      sshTarget: string;
      state: 'connected';
      consecutiveHealthFailures: number;
    }>;
  }).tunnels;
  tunnelMap.set('stale-tunnel', {
    id: 'stale-tunnel',
    closeForward: async () => { killed = true; },
    localPort: 23456,
    host: 'remote.example',
    user: 'test',
    sshPort: 22,
    remotePort: 8000,
    sshTarget: 'test@remote.example',
    state: 'connected',
    consecutiveHealthFailures: 0,
  });

  const disconnected = new Promise<{ id: string; error?: string }>((resolve) => {
    manager.once('tunnel-disconnected', resolve);
  });
  await (manager as unknown as { checkConnectedTunnels(): Promise<void> })
    .checkConnectedTunnels();

  assert.equal(killed, true);
  assert.equal(manager.getRuntimeUrl('stale-tunnel'), null);
  assert.deepEqual(await disconnected, {
    id: 'stale-tunnel',
    error: 'Remote runtime health check failed: forward is no longer reachable',
  });
});

test('a wake probe removes a stale tunnel after its first failed check', async () => {
  const manager = new SSHTunnelManager({
    healthCheckIntervalMs: 0,
    healthFailureThreshold: 2,
    healthProbe: async () => {
      throw new Error('forward did not survive sleep');
    },
  });
  let killed = false;
  const tunnelMap = (manager as unknown as {
    tunnels: Map<string, {
      id: string;
      closeForward: () => Promise<void>;
      localPort: number;
      host: string;
      user: string;
      sshPort: number;
      remotePort: number;
      sshTarget: string;
      state: 'connected';
      consecutiveHealthFailures: number;
    }>;
  }).tunnels;
  tunnelMap.set('wake-tunnel', {
    id: 'wake-tunnel',
    closeForward: async () => { killed = true; },
    localPort: 23459,
    host: 'remote.example',
    user: 'test',
    sshPort: 22,
    remotePort: 8000,
    sshTarget: 'test@remote.example',
    state: 'connected',
    consecutiveHealthFailures: 0,
  });
  const disconnected = new Promise<{ id: string; error?: string }>((resolve) => {
    manager.once('tunnel-disconnected', resolve);
  });

  assert.equal(
    await manager.checkHealth('wake-tunnel', { disconnectOnFailure: true }),
    false,
  );
  assert.equal(killed, true);
  assert.deepEqual(await disconnected, {
    id: 'wake-tunnel',
    error: 'Remote runtime health check failed: forward did not survive sleep',
  });
});

test('a wake probe strengthens an overlapping periodic health check', async () => {
  let rejectProbe!: (error: Error) => void;
  let probes = 0;
  const manager = new SSHTunnelManager({
    healthCheckIntervalMs: 0,
    healthFailureThreshold: 2,
    healthProbe: () => {
      probes += 1;
      return new Promise<void>((_resolve, reject) => {
        rejectProbe = reject;
      });
    },
  });
  const tunnelMap = (manager as unknown as {
    tunnels: Map<string, {
      id: string;
      closeForward: () => Promise<void>;
      localPort: number;
      host: string;
      user: string;
      sshPort: number;
      remotePort: number;
      sshTarget: string;
      state: 'connected';
      consecutiveHealthFailures: number;
    }>;
  }).tunnels;
  tunnelMap.set('overlap-tunnel', {
    id: 'overlap-tunnel',
    closeForward: async () => {},
    localPort: 23460,
    host: 'remote.example',
    user: 'test',
    sshPort: 22,
    remotePort: 8000,
    sshTarget: 'test@remote.example',
    state: 'connected',
    consecutiveHealthFailures: 0,
  });

  const periodicCheck = manager.checkHealth('overlap-tunnel');
  const wakeCheck = manager.checkHealth('overlap-tunnel', { disconnectOnFailure: true });
  assert.equal(probes, 1);
  rejectProbe(new Error('shared forward is stale'));
  await Promise.all([periodicCheck, wakeCheck]);

  assert.equal(manager.getRuntimeUrl('overlap-tunnel'), null);
});

test('immediate health probes coalesce with each other', async () => {
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  let probes = 0;
  const manager = new SSHTunnelManager({
    healthCheckIntervalMs: 0,
    healthProbe: async () => {
      probes += 1;
      await probeGate;
    },
  });
  const tunnelMap = (manager as unknown as {
    tunnels: Map<string, {
      id: string;
      closeForward: () => Promise<void>;
      localPort: number;
      host: string;
      user: string;
      sshPort: number;
      remotePort: number;
      sshTarget: string;
      state: 'connected';
      consecutiveHealthFailures: number;
    }>;
  }).tunnels;
  tunnelMap.set('healthy-tunnel', {
    id: 'healthy-tunnel',
    closeForward: async () => {},
    localPort: 23457,
    host: 'remote.example',
    user: 'test',
    sshPort: 22,
    remotePort: 8000,
    sshTarget: 'test@remote.example',
    state: 'connected',
    consecutiveHealthFailures: 0,
  });

  const first = manager.checkHealth('healthy-tunnel');
  const second = manager.checkHealth('healthy-tunnel');
  assert.equal(probes, 1);
  releaseProbe();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
});

test('health monitoring tolerates a transient probe failure', async () => {
  let probes = 0;
  const manager = new SSHTunnelManager({
    healthCheckIntervalMs: 0,
    healthFailureThreshold: 2,
    healthProbe: async () => {
      probes += 1;
      if (probes === 1) throw new Error('temporary packet loss');
    },
  });
  let killed = false;
  const tunnelMap = (manager as unknown as {
    tunnels: Map<string, {
      id: string;
      closeForward: () => Promise<void>;
      localPort: number;
      host: string;
      user: string;
      sshPort: number;
      remotePort: number;
      sshTarget: string;
      state: 'connected';
      consecutiveHealthFailures: number;
    }>;
  }).tunnels;
  tunnelMap.set('flaky-tunnel', {
    id: 'flaky-tunnel',
    closeForward: async () => { killed = true; },
    localPort: 23458,
    host: 'remote.example',
    user: 'test',
    sshPort: 22,
    remotePort: 8000,
    sshTarget: 'test@remote.example',
    state: 'connected',
    consecutiveHealthFailures: 0,
  });

  assert.equal(await manager.checkHealth('flaky-tunnel'), true);
  assert.equal(killed, false);
  assert.equal(await manager.checkHealth('flaky-tunnel'), true);
  assert.equal(killed, false);
});
