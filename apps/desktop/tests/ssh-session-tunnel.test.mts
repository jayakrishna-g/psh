import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection, type AddressInfo } from 'node:net';
import test from 'node:test';
import { SSHTunnelManager } from '../src/main/ssh/tunnel-manager.ts';

class Session extends EventEmitter {
  connected = true;
  channels = 0;
  async ready() { if (!this.connected) throw new Error('not connected'); }
  async openSocket(port: number) {
    this.channels++;
    const socket = createConnection(port, '127.0.0.1');
    await once(socket, 'connect');
    return socket;
  }
  close() { this.connected = false; this.emit('closed', new Error('connection dropped')); }
}

test('session drop replaces only its forward and keeps the renderer endpoint stable', { timeout: 10_000 }, async (t) => {
  const headers = { authorization: 'Bearer runtime-token' };
  const remote = createServer((request, response) => {
    response.writeHead(request.headers.authorization === headers.authorization ? 200 : 401);
    response.end('runtime');
  });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const sessions = new Map([['one', new Session()], ['two', new Session()]]);
  let lookups = 0;
  const manager = new SSHTunnelManager({
    healthCheckIntervalMs: 0,
    sessions: {
      get(identity) { lookups++; return sessions.get(identity.host)!; },
      closeAll() { for (const session of sessions.values()) session.close(); },
    },
  });
  t.after(async () => {
    await manager.disconnectAll();
    remote.closeAllConnections();
    await new Promise<void>((resolve) => remote.close(() => resolve()));
  });
  const opts = { id: 'one', host: 'one', user: 'alice', remotePort: (remote.address() as AddressInfo).port, authToken: 'runtime-token' };
  const endpoint = await manager.connect(opts);
  const other = await manager.connect({ ...opts, id: 'two', host: 'two' });
  assert.equal(await (await fetch(`${endpoint.runtimeUrl}/health`, { headers })).text(), 'runtime');
  assert.deepEqual(await manager.connect(opts), endpoint);
  assert.equal(lookups, 2, 'reusing a connected forward does not acquire another session');
  const dropped = once(manager, 'tunnel-disconnected');
  const old = sessions.get('one')!;
  old.close();
  await dropped;
  assert.equal(manager.isConnected('one'), false);
  assert.equal((await fetch(`${endpoint.runtimeUrl}/health`, { headers })).status, 503);
  assert.equal((await fetch(`${other.runtimeUrl}/health`, { headers })).status, 200);
  assert.equal(old.listenerCount('closed'), 0);

  sessions.set('one', new Session());
  assert.deepEqual(await manager.connect(opts), endpoint);
  assert.equal((await fetch(`${endpoint.runtimeUrl}/health`, { headers })).status, 200);
  assert.equal((await fetch(`${endpoint.runtimeUrl}/health`)).status, 401, 'relay does not supply credentials to unauthenticated callers');
  await manager.releaseEndpoint('one');
  await assert.rejects(fetch(`${endpoint.runtimeUrl}/health`, { headers }));
  assert.equal((await fetch(`${other.runtimeUrl}/health`, { headers })).status, 200);
});

test('disconnect during validation cannot publish a stale forward', { timeout: 10_000 }, async (t) => {
  const session = new Session();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let probing!: () => void;
  const probeStarted = new Promise<void>((resolve) => { probing = resolve; });
  const manager = new SSHTunnelManager({
    sessions: { get: () => session, closeAll: () => session.close() },
    healthCheckIntervalMs: 0,
    healthProbe: async () => { probing(); await gate; },
  });
  t.after(() => manager.disconnectAll());
  let connected = 0;
  manager.on('tunnel-connected', () => connected++);
  const connection = manager.connect({ id: 'one', host: 'one', user: 'alice', remotePort: 12345 });
  const rejected = assert.rejects(connection, /superseded/);
  await probeStarted;
  await manager.disconnect('one');
  release();
  await rejected;
  assert.equal(connected, 0);
  assert.equal(manager.getRuntimeUrl('one'), null);
  assert.equal(session.listenerCount('closed'), 0);
});

test('shutdown waits for cleanup already started by a session-close event', { timeout: 10_000 }, async (t) => {
  const session = new Session();
  const manager = new SSHTunnelManager({
    sessions: { get: () => session, closeAll: () => session.close() },
    healthCheckIntervalMs: 0,
    healthProbe: async () => {},
  });
  t.after(() => manager.disconnectAll());
  await manager.connect({ id: 'one', host: 'one', user: 'alice', remotePort: 12345 });
  const entry = (manager as unknown as { tunnels: Map<string, { closeForward(): Promise<void> }> }).tunnels.get('one')!;
  const close = entry.closeForward;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.after(() => release());
  entry.closeForward = async () => { await close(); await gate; };
  let finished = false;
  const stopping = manager.disconnectAll().then(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const completedBeforeCleanup = finished;
  release();
  await stopping;
  assert.equal(completedBeforeCleanup, false);
});

test('a replacement forward cannot borrow the previous generation health result', { timeout: 10_000 }, async (t) => {
  const session = new Session();
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  let markOldStarted!: () => void;
  const oldStarted = new Promise<void>((resolve) => { markOldStarted = resolve; });
  let probes = 0;
  const manager = new SSHTunnelManager({
    sessions: { get: () => session, closeAll: () => session.close() },
    healthCheckIntervalMs: 0,
    healthProbe: async () => {
      probes++;
      if (probes === 2) { markOldStarted(); await oldGate; }
      else if (probes === 4) throw new Error('replacement forward is unreachable');
    },
  });
  t.after(async () => { releaseOld(); await manager.disconnectAll(); });
  const options = { id: 'one', host: 'one', user: 'alice', remotePort: 12345 };
  await manager.connect(options);
  const oldCheck = manager.checkHealth('one');
  await oldStarted;
  await manager.disconnect('one');
  await manager.connect({ ...options, authToken: 'replacement-token' });

  const replacementCheck = manager.checkHealth('one', { disconnectOnFailure: true });
  releaseOld();
  assert.equal(await replacementCheck, false, 'the replacement must receive its own health probe');
  assert.equal(await oldCheck, false, 'a retired forward cannot report current authority');
  assert.equal(probes, 4);
  assert.equal(manager.isConnected('one'), false);
});

test('changing the login behind one alias cannot reuse the previous user forward', async (t) => {
  const sessions = new Map([['alice', new Session()], ['bob', new Session()]]);
  const acquired: string[] = [];
  const manager = new SSHTunnelManager({
    sessions: {
      get(identity) { acquired.push(identity.user); return sessions.get(identity.user)!; },
      closeAll() { for (const session of sessions.values()) session.close(); },
    },
    healthCheckIntervalMs: 0, healthProbe: async () => {},
  });
  t.after(() => manager.disconnectAll());
  const options = { id: 'one', host: 'example', configAlias: 'devbox', user: 'alice', remotePort: 12345 };
  const endpoint = await manager.connect(options);
  assert.deepEqual(await manager.connect({ ...options, user: 'bob' }), endpoint);
  assert.deepEqual(acquired, ['alice', 'bob']);
  assert.equal(sessions.get('alice')!.listenerCount('closed'), 0);
  assert.equal(sessions.get('bob')!.listenerCount('closed'), 1);
});

test('changing a runtime transport token requires fresh endpoint validation', async (t) => {
  const session = new Session();
  const tokens: Array<string | undefined> = [];
  const manager = new SSHTunnelManager({
    sessions: { get: () => session, closeAll: () => session.close() },
    healthCheckIntervalMs: 0,
    healthProbe: async (_port, token) => {
      tokens.push(token);
      if (token === 'invalid-replacement-token') throw new Error('replacement token was refused');
    },
  });
  t.after(() => manager.disconnectAll());
  const options = { id: 'one', host: 'example', user: 'alice', remotePort: 12345, authToken: 'initial-token' };
  await manager.connect(options);
  await assert.rejects(manager.connect({ ...options, authToken: 'invalid-replacement-token' }), /token was refused/);
  assert.deepEqual(tokens, ['initial-token', 'invalid-replacement-token']);
  assert.equal(manager.isConnected('one'), false);
});
