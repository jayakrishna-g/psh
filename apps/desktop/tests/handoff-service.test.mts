import assert from 'node:assert/strict';
import test from 'node:test';
import type { HandoffPlan, HandoffProjectInfo } from 'cairnly-runtime-bindings/handoff';
import { HandoffService, type HandoffRuntimeApi } from '../src/main/services/handoff/handoff-service.ts';
import { parsePreflightRequest, parseStartRequest } from '../src/main/services/handoff/requests.ts';
import type { HandoffProgress, HandoffStartRequest } from '../src/shared/handoff-types.ts';
import type { SpaceSummary } from '../src/shared/space-types.ts';

const LOCAL = 'http://127.0.0.1:4100';
const REMOTE = 'http://127.0.0.1:4200';
const MANAGED = '/home/dev/.cairnly/alice/handoff-projects/hp_0123456789abcdef/app';

function space(overrides: Partial<SpaceSummary>): SpaceSummary {
  return {
    id: 'space_local', name: 'This Mac', icon: 'monitor', color: '#66c2e9', kind: 'local', isActive: true,
    status: 'connected', connected: true, runtimeUrl: LOCAL, runtimeTransportToken: null, generation: 3,
    hostId: null, workspaceIds: ['ws_src'], lastActiveWorkspaceId: 'ws_src', error: null, failure: null,
    connection: null, ...overrides,
  };
}

const PROJECT: HandoffProjectInfo = {
  project_id: 'hp_0123456789abcdef', name: 'app', path: '/Users/me/code/app', hostname: 'mac',
  git: { branch: 'main', head: 'a'.repeat(40), dirty: true, root_commits: ['r'.repeat(40)] },
};

function plan(overrides: Partial<HandoffPlan> = {}): HandoffPlan {
  return { project_id: PROJECT.project_id, path: MANAGED, mode: 'create', origin: false, hostname: 'devbox', known_commits: [], ...overrides };
}

function archive(bytes: number[], chunks = 1): Response {
  const data = new Uint8Array(bytes);
  const size = Math.ceil(data.length / chunks);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < data.length; offset += size) controller.enqueue(data.slice(offset, offset + size));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-length': String(data.length) } });
}

async function drain(body: unknown): Promise<number[]> {
  if (body instanceof Uint8Array) return [...body];
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const bytes: number[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return bytes;
    bytes.push(...value);
  }
}

type StoredForTest = { id: string; kind: 'local' | 'ssh'; label: string; workspaceRoot: string; spaceId: string };

function harness(options: {
  plan?: HandoffPlan;
  chatExport?: () => Promise<Response>;
  importFiles?: (body: unknown, signal?: AbortSignal) => Promise<void>;
  findWorkspacesAt?: (workspaceRoot: string) => Promise<string[]>;
  describe?: () => Promise<HandoffProjectInfo>;
  workspaces?: StoredForTest[];
  /** Runtime workspace IDs already registered at a resolved path on the target. */
  registeredAt?: Record<string, string[]>;
} = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  let accountCurrent = true;
  const spaces = [
    space({}),
    space({
      id: 'space_dev', name: 'devbox', kind: 'ssh', isActive: false, runtimeUrl: REMOTE, generation: 7,
      hostId: 'host_dev', workspaceIds: [], lastActiveWorkspaceId: null,
      connection: { host: 'devbox.internal', user: 'dev', port: 22, configAlias: 'devbox' },
    }),
  ];
  const target = options.plan ?? plan();
  const runtime: HandoffRuntimeApi = {
    async describeHandoffProject(url, workspaceId) {
      calls.push(['describe', url, workspaceId]);
      return options.describe ? options.describe() : PROJECT;
    },
    async planHandoffDestination(url, project) {
      calls.push(['plan', url, project.project_id]);
      return target;
    },
    async exportChatHandoff(url, workspaceId, chatId) {
      calls.push(['exportChat', url, workspaceId, chatId]);
      return options.chatExport ? options.chatExport() : new Response(new Uint8Array([9, 9]), { headers: { 'x-cairnly-handoff-revision': 'rev-1' } });
    },
    async exportHandoffFiles(url, workspaceId, request) {
      calls.push(['exportFiles', url, workspaceId, request]);
      return archive([1, 2, 3, 4, 5, 6], 3);
    },
    async importHandoffFiles(url, request, body, signal) {
      calls.push(['importFiles', url, request]);
      if (options.importFiles) await options.importFiles(body, signal);
      const bytes = await drain(body);
      calls.push(['received', bytes]);
      return {
        workspace_root: target.path, mode: request.mode, files: 2, deleted: 0, branch: 'main',
        head: 'a'.repeat(40), backups: [], warnings: ['Skipped x: link'],
      };
    },
    async importChatHandoff(url, workspaceId, body, importOptions) {
      calls.push(['importChat', url, workspaceId, await drain(body), importOptions]);
      return { chat: { chat_id: 'chat_moved' } as never, warnings: [] };
    },
    async completeChatHandoff(url, workspaceId, chatId, request) {
      calls.push(['complete', url, workspaceId, chatId, request]);
      return { chat_id: chatId, archived: request.archive !== false };
    },
    async findWorkspacesAt(url, workspaceRoot) {
      if (options.findWorkspacesAt) return options.findWorkspacesAt(workspaceRoot);
      return options.registeredAt?.[workspaceRoot] ?? [];
    },
  };
  const workspaces = options.workspaces ?? [
    { id: 'ws_src', kind: 'local', label: 'App', workspaceRoot: '/Users/me/code/app', spaceId: 'space_local' },
  ];
  const service = new HandoffService({
    spaces: { getSnapshot: () => ({ activeSpaceId: 'space_local', spaces }) },
    workspaces: () => workspaces.map((workspace) => ({ ...workspace, workspaceKey: workspace.id, createdAt: '', updatedAt: '' })) as never,
    orchestrator: {
      captureWorkspaceAttachmentScope: (_kind, accountId) => {
        if (accountId !== 'alice') throw new Error('superseded');
        return () => accountCurrent;
      },
      attachLocalWorkspace: async (path, url, label, shouldPersist) => {
        calls.push(['attachLocal', path, url, label, shouldPersist()]);
        return { workspaceId: 'ws_local_dst' };
      },
    },
    ssh: {
      addWorkspace: async (config, attachOptions) => {
        calls.push(['attachSsh', config, attachOptions.shouldPersist()]);
        return { id: 'ws_remote' };
      },
    },
    runtime,
    progressIntervalMs: 0,
  });
  const progress: HandoffProgress[] = [];
  service.on('progress', (event) => progress.push(event));
  return { service, calls, progress, spaces, setAccountCurrent: (value: boolean) => { accountCurrent = value; } };
}

function startRequest(overrides: Partial<HandoffStartRequest> = {}): HandoffStartRequest {
  return {
    handoffId: 'h1',
    owner: { accountId: 'alice', runtimeUrl: LOCAL, generation: 3 },
    source: { spaceId: 'space_local', runtimeUrl: LOCAL, generation: 3, workspaceId: 'ws_src', chatId: 'chat_1' },
    target: { spaceId: 'space_dev', runtimeUrl: REMOTE, generation: 7 },
    archiveSource: true,
    ...overrides,
  };
}

test('preflight asks the source who the project is and the target where it goes', async () => {
  const { service, calls } = harness({ plan: plan({ mode: 'update', origin: true, path: '/home/dev/app' }) });
  const preflight = await service.preflight({
    accountId: 'alice',
    source: { spaceId: 'space_local', runtimeUrl: LOCAL, generation: 3, workspaceId: 'ws_src' },
    target: { spaceId: 'space_dev', runtimeUrl: REMOTE, generation: 7 },
  });
  assert.deepEqual(preflight, {
    projectName: 'app', mode: 'update', returning: true, destinationPath: '/home/dev/app', targetHost: 'devbox',
  });
  assert.deepEqual(calls, [['describe', LOCAL, 'ws_src'], ['plan', REMOTE, PROJECT.project_id]]);
});

test('moves the Chat and project to where the target keeps it, streaming the archive', async () => {
  const { service, calls, progress } = harness();
  const result = await service.start(startRequest());

  assert.deepEqual(result, {
    handoffId: 'h1', targetSpaceId: 'space_dev', workspaceId: 'ws_remote', chatId: 'chat_moved',
    workspaceRoot: MANAGED, mode: 'create', files: 2, archivedSource: true, backups: [],
    warnings: ['Skipped x: link'],
  });
  assert.deepEqual(calls.map(([name]) => name), [
    'describe', 'plan', 'exportChat', 'exportFiles', 'importFiles', 'received', 'attachSsh', 'importChat', 'complete',
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'exportFiles')?.[3], { mode: 'create', known_commits: [] });
  assert.deepEqual(calls.find(([name]) => name === 'importFiles')?.[2], { mode: 'create' });
  assert.deepEqual(calls.find(([name]) => name === 'received')?.[1], [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(calls.find(([name]) => name === 'attachSsh')?.slice(1), [{
    label: 'App', host: 'devbox.internal', user: 'dev', port: 22, remoteRoot: MANAGED,
    identityFile: undefined, configAlias: 'devbox',
  }, true]);
  assert.deepEqual(calls.find(([name]) => name === 'importChat')?.slice(1), [REMOTE, 'ws_remote', [9, 9], { sourceSpace: 'This Mac' }]);
  assert.deepEqual(calls.find(([name]) => name === 'complete')?.slice(1), [LOCAL, 'ws_src', 'chat_1', {
    target_space: 'devbox', target_host: 'devbox', target_workspace_root: MANAGED,
    target_chat_id: 'chat_moved', archive: true, expected_revision: 'rev-1',
  }]);
  const phases = [...new Set(progress.map((event) => event.phase))];
  assert.deepEqual(phases, ['preparing', 'packing', 'transferring', 'unpacking', 'registering', 'moving-chat', 'finishing']);
  const transfer = progress.filter((event) => event.phase === 'transferring');
  assert.equal(transfer.at(-1)?.transferred, 6);
  assert.equal(transfer.at(-1)?.total, 6);
  assert.equal(progress.find((event) => event.phase === 'registering')?.cancellable, false);
});

test('a project the target already holds is updated with only what it lacks', async () => {
  const known = ['c'.repeat(40), 'd'.repeat(40)];
  const { service, calls } = harness({ plan: plan({ mode: 'update', known_commits: known }) });
  await service.start(startRequest());
  assert.deepEqual(calls.find(([name]) => name === 'exportFiles')?.[3], { mode: 'update', known_commits: known });
  assert.deepEqual(calls.find(([name]) => name === 'importFiles')?.[2], { mode: 'update' });
});

test('handing back to This Mac attaches the folder locally', async () => {
  const { service, calls, spaces } = harness({
    plan: plan({ mode: 'update', origin: true, path: '/Users/me/code/app' }),
    workspaces: [{ id: 'ws_dev', kind: 'ssh', label: 'App', workspaceRoot: MANAGED, spaceId: 'space_dev' }],
  });
  spaces[1]!.workspaceIds = ['ws_dev'];
  await service.start(startRequest({
    owner: { accountId: 'alice', runtimeUrl: REMOTE, generation: 7 },
    source: { spaceId: 'space_dev', runtimeUrl: REMOTE, generation: 7, workspaceId: 'ws_dev', chatId: 'chat_1' },
    target: { spaceId: 'space_local', runtimeUrl: LOCAL, generation: 3 },
  }));
  assert.deepEqual(calls.find(([name]) => name === 'attachLocal')?.slice(1), ['/Users/me/code/app', LOCAL, 'App', true]);
});

test('a project the target Space already has is reused, even under another spelling', async () => {
  const { service, calls, spaces } = harness({
    plan: plan({ mode: 'update', origin: true, path: '/private/tmp/app' }),
    workspaces: [
      { id: 'ws_dev', kind: 'ssh', label: 'App', workspaceRoot: MANAGED, spaceId: 'space_dev' },
      { id: 'ws_home', kind: 'local', label: 'App', workspaceRoot: '/tmp/app', spaceId: 'space_local' },
    ],
    registeredAt: { '/private/tmp/app': ['ws_home'] },
  });
  spaces[1]!.workspaceIds = ['ws_dev'];
  const result = await service.start(startRequest({
    owner: { accountId: 'alice', runtimeUrl: REMOTE, generation: 7 },
    source: { spaceId: 'space_dev', runtimeUrl: REMOTE, generation: 7, workspaceId: 'ws_dev', chatId: 'chat_1' },
    target: { spaceId: 'space_local', runtimeUrl: LOCAL, generation: 3 },
  }));
  assert.equal(result.workspaceId, 'ws_home');
  assert.equal(calls.some(([name]) => name === 'attachLocal'), false, 'no duplicate project is attached');
  assert.deepEqual(calls.find(([name]) => name === 'importChat')?.slice(1, 3), [LOCAL, 'ws_home']);
});

test('a busy Chat stops the hand-off before any files move', async () => {
  const { service, calls } = harness({
    chatExport: async () => { throw new Error('Wait for the current reply to finish'); },
  });
  await assert.rejects(service.start(startRequest()), /Could not prepare the hand-off: Wait for the current reply/);
  assert.equal(calls.some(([name]) => name === 'exportFiles' || name === 'importFiles'), false);
});

test('cancelling during the transfer aborts it; afterwards it is too late', async () => {
  const { service, calls } = harness({
    importFiles: (_body, signal) => new Promise<void>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const pending = service.start(startRequest());
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(service.cancel('h1'), true);
  await assert.rejects(pending, /Hand-off cancelled\. The Chat stays in this Space\./);
  assert.equal(calls.some(([name]) => name === 'attachSsh'), false);

  const second = harness();
  second.service.on('progress', (event) => {
    if (event.phase === 'registering') assert.equal(second.service.cancel('h1'), false);
  });
  await second.service.start(startRequest());
});

test('a stop that lands after the project arrived says so', async () => {
  let release!: () => void;
  const { service, calls } = harness({
    importFiles: () => new Promise<void>((resolve) => { release = resolve; }),
  });
  const pending = service.start(startRequest());
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(service.cancel('h1'), true);
  release();
  await assert.rejects(pending, /stopped after the project reached the other Space/);
  assert.equal(calls.some(([name]) => name === 'importChat'), false);
});

test('a failed project lookup stops the hand-off instead of duplicating the project', async () => {
  const failing = harness({ findWorkspacesAt: async () => { throw new Error('connection reset'); } });
  await assert.rejects(failing.service.start(startRequest()), /could not open it there \(connection reset\)/);
  assert.equal(failing.calls.some(([name]) => name === 'attachSsh'), false);

  const older = harness({ findWorkspacesAt: async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); } });
  await older.service.start(startRequest());
  assert.equal(older.calls.some(([name]) => name === 'attachSsh'), true);
});

test('stops when a Space reconnects or the account changes', async () => {
  const reconnected = harness();
  reconnected.spaces[1]!.generation = 8;
  await assert.rejects(reconnected.service.start(startRequest()), /devbox is not connected/);

  const switched = harness();
  await assert.rejects(switched.service.start(startRequest({ owner: { accountId: 'bob', runtimeUrl: LOCAL, generation: 3 } })), /account changed/);

  const midway = harness({ importFiles: async () => { midway.setAccountCurrent(false); } });
  await assert.rejects(midway.service.start(startRequest()), /disconnected during the hand-off/);
  assert.equal(midway.calls.some(([name]) => name === 'attachSsh'), false);
});

test('rejects the same Space, foreign projects and duplicate runs', async () => {
  const { service } = harness();
  await assert.rejects(service.start(startRequest({
    target: { spaceId: 'space_local', runtimeUrl: LOCAL, generation: 3 },
  })), /different Space/);
  await assert.rejects(service.start(startRequest({
    source: { spaceId: 'space_local', runtimeUrl: LOCAL, generation: 3, workspaceId: 'ws_other', chatId: 'chat_1' },
  })), /does not belong to the source Space/);
  const first = service.start(startRequest());
  await assert.rejects(service.start(startRequest({ handoffId: 'h2' })), /already being handed off/);
  await first;
});

test('an older Runtime without hand-off gets an actionable message', async () => {
  const { service } = harness({
    describe: async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); },
  });
  await assert.rejects(service.start(startRequest()), /This Mac runs a Cairnly version without hand-off/);
});

test('IPC requests are validated before reaching the service', () => {
  const start = parseStartRequest({
    handoffId: ' h1 ', owner: { accountId: 'alice', runtimeUrl: LOCAL, generation: 3 },
    source: { spaceId: 'space_local', runtimeUrl: LOCAL, generation: 3, workspaceId: 'ws_src', chatId: 'chat_1' },
    target: { spaceId: 'space_dev', runtimeUrl: REMOTE, generation: 7, destination: '/ignored' },
  });
  assert.equal(start.handoffId, 'h1');
  assert.deepEqual(start.target, { spaceId: 'space_dev', runtimeUrl: REMOTE, generation: 7 });
  assert.equal(start.archiveSource, true);
  assert.throws(() => parseStartRequest({ ...start, target: { ...start.target, generation: -1 } }), /generation/);
  assert.throws(() => parseStartRequest({ ...start, source: { ...start.source, chatId: '' } }), /chatId/);
  const preflight = parsePreflightRequest({
    accountId: 'alice',
    source: { spaceId: 'space_local', runtimeUrl: LOCAL, generation: 3, workspaceId: 'ws_src' },
    target: { spaceId: 'space_dev', runtimeUrl: REMOTE, generation: 7 },
  });
  assert.deepEqual(preflight.target, { spaceId: 'space_dev', runtimeUrl: REMOTE, generation: 7 });
  assert.throws(() => parsePreflightRequest({ accountId: 'alice' }), /source is required/);
});
