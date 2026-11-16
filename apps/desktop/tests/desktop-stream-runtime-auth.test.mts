import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import {
  configureRuntimeAuthToken,
  runtimeAuthTokenForUrl,
} from 'zod-runtime-bindings/runtime-auth';
import {
  DesktopStreamRegistry,
} from '../src/renderer/src/lib/desktop-stream-manager.ts';
import type { ChatStreamManagerOptions } from 'zod-runtime-bindings/stream-manager';
import { CHAT_OPEN_TURNS } from 'zod-runtime-bindings/api';

const RUNTIME_ONE = 'http://127.0.0.1:47101';
const RUNTIME_TWO = 'http://127.0.0.1:47102';
const RUNTIME_THREE = 'http://127.0.0.1:47103';

afterEach(() => {
  configureRuntimeAuthToken(null, RUNTIME_ONE);
  configureRuntimeAuthToken(null, RUNTIME_TWO);
  configureRuntimeAuthToken(null, RUNTIME_THREE);
  configureRuntimeAuthToken(null);
});

class FakeStreamManager {
  readonly connectCalls: string[] = [];
  readonly disconnectCalls: Array<{ preserveState?: boolean } | undefined> = [];
  readonly openChatCalls: string[] = [];
  private connectedUrl: string | null = null;

  constructor(readonly options: ChatStreamManagerOptions) {}

  async connect(runtimeUrl: string): Promise<void> {
    if (this.connectedUrl === runtimeUrl) return;
    this.connectedUrl = runtimeUrl;
    this.connectCalls.push(runtimeUrl);
  }

  disconnect(options?: { preserveState?: boolean }): void {
    this.disconnectCalls.push(options);
    this.connectedUrl = null;
  }

  async openChat(chatId: string): Promise<void> {
    this.openChatCalls.push(chatId);
  }
}

async function flushAsyncWork(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('local socket authorization failure verifies the session without issuing logout', (t) => {
  const messages: unknown[] = [];
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { electronAPI: { sendMessage: (message: unknown) => messages.push(message) } },
  });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  let manager!: FakeStreamManager;
  let verifications = 0;
  const registry = new DesktopStreamRegistry({
    requestLocalAuthVerification: () => { verifications += 1; },
    createStreamManager: (options) => {
      manager = new FakeStreamManager(options);
      return manager as never;
    },
  });
  registry.setLocalRuntimeUrl(RUNTIME_ONE);
  manager.options.onConnectionError?.(Object.assign(new Error('Missing runtime transport token'), {
    code: 'unauthorized',
  }));
  assert.deepEqual(messages, [], 'transport failure must not issue an OAuth logout');
  assert.equal(verifications, 1);
  registry.disconnectAll();
});

test('host endpoints install, rotate, and clear independent runtime credentials', () => {
  const registry = new DesktopStreamRegistry({ autoConnectRemote: false });

  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: `${RUNTIME_ONE}/`,
    runtimeTransportToken: 'token-one',
    generation: 1,
    workspaceIds: ['ws_one'],
  });
  registry.updateHostEndpoint({
    hostId: 'host-two',
    runtimeUrl: RUNTIME_TWO,
    runtimeTransportToken: 'token-two',
    generation: 1,
    workspaceIds: ['ws_two'],
  });

  assert.equal(runtimeAuthTokenForUrl(RUNTIME_ONE), 'token-one');
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_TWO), 'token-two');

  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: RUNTIME_THREE,
    runtimeTransportToken: 'token-three',
    generation: 2,
    workspaceIds: ['ws_one'],
  });

  assert.equal(runtimeAuthTokenForUrl(RUNTIME_ONE), null);
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_TWO), 'token-two');
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_THREE), 'token-three');

  registry.updateHostEndpoint({
    hostId: 'host-two',
    runtimeUrl: null,
    runtimeTransportToken: null,
    generation: 2,
    workspaceIds: ['ws_two'],
  });

  assert.equal(runtimeAuthTokenForUrl(RUNTIME_TWO), null);
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_THREE), 'token-three');
  registry.disconnectAll();
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_THREE), null);
});

test('local token rotation reconnects and restores open chat rooms', async () => {
  const managers: FakeStreamManager[] = [];
  const registry = new DesktopStreamRegistry({ createStreamManager: options => {
    const manager = new FakeStreamManager(options);
    managers.push(manager);
    return manager as never;
  } });
  registry.configureLocalRuntimeConnection(RUNTIME_ONE, 'first-token');
  registry.setLocalRuntimeUrl(RUNTIME_ONE);
  await registry.openChat({ runtimeUrl: RUNTIME_ONE, workspaceId: 'ws_one', chatId: 'chat_one' });
  registry.configureLocalRuntimeConnection(RUNTIME_ONE, 'replacement-token');
  await flushAsyncWork();
  assert.equal(managers.length, 1, 'keep the existing chat manager and its state');
  assert.deepEqual(managers[0]?.disconnectCalls, [{ preserveState: true }]);
  assert.deepEqual(managers[0]?.connectCalls, [RUNTIME_ONE, RUNTIME_ONE]);
  assert.deepEqual(managers[0]?.openChatCalls, ['chat_one', 'chat_one']);
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_ONE), 'replacement-token');
  registry.disconnectAll();
});

test('remote endpoints without a transport token are never published', () => {
  const registry = new DesktopStreamRegistry({ autoConnectRemote: false });

  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: RUNTIME_ONE,
    runtimeTransportToken: null,
    generation: 1,
    workspaceIds: ['ws_one'],
  });

  assert.equal(registry.getWorkspaceEndpointGeneration('ws_one'), 1);
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_ONE), null);
  assert.equal(registry.isTargetCurrent({
    workspaceId: 'ws_one',
    runtimeUrl: RUNTIME_ONE,
    chatId: 'chat_one',
  }, 1), false);
  registry.disconnectAll();
});

test('workspace session restores host generation bindings before host state arrives', () => {
  const registry = new DesktopStreamRegistry({ autoConnectRemote: false });

  registry.updateWorkspaceSession({
    workspaceId: 'ws_one',
    kind: 'ssh',
    hostId: 'host-one',
    runtimeUrl: RUNTIME_ONE,
    runtimeTransportToken: 'session-token',
    generation: 4,
    workspaceIds: ['ws_one', 'ws_two'],
  });
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_ONE), 'session-token');
  assert.equal(registry.getWorkspaceEndpointGeneration('ws_one'), 4);
  assert.equal(registry.getWorkspaceEndpointGeneration('ws_two'), 4);
  assert.equal(registry.isTargetCurrent({
    workspaceId: 'ws_two',
    runtimeUrl: RUNTIME_ONE,
    chatId: 'chat_two',
  }, 4), true);

  registry.disconnectAll();
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_ONE), null);
});

test('stale workspace session cannot replace a newer host endpoint or credential', () => {
  const registry = new DesktopStreamRegistry({ autoConnectRemote: false });

  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: RUNTIME_TWO,
    runtimeTransportToken: 'new-token',
    generation: 5,
    workspaceIds: ['ws_one'],
  });
  registry.updateWorkspaceSession({
    workspaceId: 'ws_one',
    kind: 'ssh',
    hostId: 'host-one',
    runtimeUrl: RUNTIME_ONE,
    runtimeTransportToken: 'stale-token',
    generation: 4,
    workspaceIds: ['ws_one'],
  });

  assert.equal(runtimeAuthTokenForUrl(RUNTIME_ONE), null);
  assert.equal(runtimeAuthTokenForUrl(RUNTIME_TWO), 'new-token');
  assert.equal(registry.getWorkspaceEndpointGeneration('ws_one'), 5);
  assert.equal(registry.isTargetCurrent({
    workspaceId: 'ws_one',
    runtimeUrl: RUNTIME_TWO,
    chatId: 'chat_one',
  }, 5), true);
  registry.disconnectAll();
});

test('disconnected workspace session clears a previously restored host endpoint', () => {
  const registry = new DesktopStreamRegistry({ autoConnectRemote: false });
  registry.updateWorkspaceSession({
    workspaceId: 'ws_one',
    kind: 'ssh',
    hostId: 'host-one',
    runtimeUrl: RUNTIME_ONE,
    runtimeTransportToken: 'session-token',
    generation: 4,
    workspaceIds: ['ws_one', 'ws_two'],
  });

  registry.updateWorkspaceSession({
    workspaceId: 'ws_one',
    kind: 'ssh',
    hostId: 'host-one',
    runtimeUrl: null,
    runtimeTransportToken: null,
    generation: 5,
    workspaceIds: ['ws_one', 'ws_two'],
  });

  assert.equal(runtimeAuthTokenForUrl(RUNTIME_ONE), null);
  assert.equal(registry.getWorkspaceEndpointGeneration('ws_one'), 5);
  assert.equal(registry.isTargetCurrent({
    workspaceId: 'ws_two',
    runtimeUrl: RUNTIME_ONE,
    chatId: 'chat_two',
  }, 5), false);
  registry.disconnectAll();
});

test('connected hosts preconnect once and restore chat rooms after endpoint replacement', async () => {
  const managers: FakeStreamManager[] = [];
  const registry = new DesktopStreamRegistry({
    createStreamManager: (options) => {
      const manager = new FakeStreamManager(options);
      managers.push(manager);
      return manager as never;
    },
    checkRemoteHostHealth: async () => ({ healthy: true }),
  });

  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: RUNTIME_ONE,
    runtimeTransportToken: 'token-one',
    generation: 1,
    workspaceIds: ['ws_one'],
  });
  await flushAsyncWork();
  assert.equal(managers.length, 1);
  assert.deepEqual(managers[0]?.connectCalls, [RUNTIME_ONE]);

  await registry.openChat({
    workspaceId: 'ws_one',
    runtimeUrl: RUNTIME_ONE,
    chatId: 'chat_one',
  });
  assert.deepEqual(managers[0]?.connectCalls, [RUNTIME_ONE]);
  assert.deepEqual(managers[0]?.openChatCalls, ['chat_one']);

  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: null,
    runtimeTransportToken: null,
    generation: 2,
    workspaceIds: ['ws_one'],
  });
  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: RUNTIME_TWO,
    runtimeTransportToken: 'token-two',
    generation: 3,
    workspaceIds: ['ws_one'],
  });
  await flushAsyncWork();

  assert.equal(managers.length, 1, 'endpoint rotation should reuse the host stream manager');
  assert.deepEqual(managers[0]?.disconnectCalls, [{ preserveState: true }]);
  assert.deepEqual(managers[0]?.connectCalls, [RUNTIME_ONE, RUNTIME_TWO]);
  assert.deepEqual(managers[0]?.openChatCalls, ['chat_one', 'chat_one']);

  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: null,
    runtimeTransportToken: null,
    generation: 4,
    workspaceIds: [],
  });
  assert.deepEqual(
    managers[0]?.disconnectCalls,
    [{ preserveState: true }, { preserveState: true }, undefined],
    'removing the final host workspace should discard its suspended manager',
  );
  registry.disconnectAll();
});

test('unexpected remote socket disconnects coalesce an immediate host health probe', async () => {
  let releaseHealthCheck!: () => void;
  const healthGate = new Promise<void>((resolve) => {
    releaseHealthCheck = resolve;
  });
  let healthChecks = 0;
  let manager!: FakeStreamManager;
  const registry = new DesktopStreamRegistry({
    createStreamManager: (options) => {
      manager = new FakeStreamManager(options);
      return manager as never;
    },
    checkRemoteHostHealth: async (hostId) => {
      assert.equal(hostId, 'host-one');
      healthChecks += 1;
      await healthGate;
      return { healthy: true };
    },
  });
  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: RUNTIME_ONE,
    runtimeTransportToken: 'token-one',
    generation: 1,
    workspaceIds: ['ws_one'],
  });
  await flushAsyncWork();

  manager.options.onDisconnect?.('transport close');
  manager.options.onDisconnect?.('transport close');
  assert.equal(healthChecks, 1);
  releaseHealthCheck();
  await healthGate;
  await flushAsyncWork();
  registry.disconnectAll();
});

test('local and remote stream failures request local auth verification', async () => {
  const managers: FakeStreamManager[] = [];
  let authVerificationRequests = 0;
  const registry = new DesktopStreamRegistry({
    createStreamManager: (options) => {
      const manager = new FakeStreamManager(options);
      managers.push(manager);
      return manager as never;
    },
    requestLocalAuthVerification: () => {
      authVerificationRequests += 1;
    },
    autoConnectRemote: false,
  });

  registry.setLocalRuntimeUrl(RUNTIME_ONE);
  await flushAsyncWork();
  managers[0]?.options.onStreamError?.(
    'chat_local',
    'The model service rejected the request as unauthorized. Please sign in again.',
  );
  assert.equal(authVerificationRequests, 1);

  registry.updateHostEndpoint({
    hostId: 'host-one',
    runtimeUrl: RUNTIME_TWO,
    runtimeTransportToken: 'remote-token',
    generation: 1,
    workspaceIds: ['ws_remote'],
  });
  managers[1]?.options.onStreamError?.('chat_remote', 'Unauthorized');
  assert.equal(authVerificationRequests, 2);
  registry.disconnectAll();
});

test('reconnect reloads an idle chat record from the workspace it was opened in', async (t) => {
  const managers: FakeStreamManager[] = [];
  const registry = new DesktopStreamRegistry({
    autoConnectRemote: false,
    createStreamManager: (options) => {
      const manager = new FakeStreamManager(options);
      managers.push(manager);
      return manager as never;
    },
  });
  const requested: string[] = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requested.push(String(input instanceof Request ? input.url : input));
    return new Response(JSON.stringify({ chat_id: 'chat-1', messages: [] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = previousFetch; registry.disconnectAll(); });

  registry.setLocalRuntimeUrl(RUNTIME_ONE);
  await registry.openChat({ workspaceId: 'ws1', chatId: 'chat-1', runtimeUrl: RUNTIME_ONE });
  const load = managers[0]!.options.loadChatRecord!;
  assert.equal((await load('chat-1'))?.chat_id, 'chat-1');
  // The record a transcript reloads is its newest turns; earlier pages stay loaded.
  assert.deepEqual(requested, [`${RUNTIME_ONE}/api/workspaces/ws1/chats/chat-1?turns=${CHAT_OPEN_TURNS}`]);
  assert.equal(await load('never-opened'), null, 'Only chats this client watches are reloaded');
});

test('scheduler metric samples reach listeners tagged with their runtime', () => {
  const managers: FakeStreamManager[] = [];
  const registry = new DesktopStreamRegistry({
    autoConnectRemote: false,
    createStreamManager: (options) => {
      const manager = new FakeStreamManager(options);
      managers.push(manager);
      return manager as never;
    },
  });
  const received: unknown[] = [];
  const unsubscribe = registry.onSchedulerMetric((event) => received.push(event));

  registry.setLocalRuntimeUrl(`${RUNTIME_ONE}/`);
  const sample = {
    kind: 'histogram' as const,
    name: 'zod.scheduler.job.e2e_ms',
    value: 12.5,
    tags: { job_id: 'runtime.log_pruning', status: 'succeeded' },
  };
  managers[0]!.options.onSchedulerMetric?.(sample);
  unsubscribe();
  managers[0]!.options.onSchedulerMetric?.(sample);

  assert.deepEqual(received, [{ ...sample, runtimeUrl: RUNTIME_ONE, runtimeScope: 'local' }]);
  registry.disconnectAll();
});
