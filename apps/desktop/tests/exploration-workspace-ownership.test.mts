import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import * as runtimeApi from 'cairnly-runtime-bindings/api';
import * as bindings from 'cairnly-runtime-bindings/node';

const require = createRequire(import.meta.url);
const compiled = await build({
  entryPoints: [new URL('../src/main/ipc/workspace-exploration.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'cjs', write: false,
  external: ['electron', 'cairnly-runtime-bindings/api', 'cairnly-runtime-bindings/node'],
});

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(os.tmpdir(), 'cairnly-exploration-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let handler!: (_event: unknown, request: unknown) => Promise<{ workspaceId: string }>;
  const module = { exports: {} as { registerExplorationWorkspaceIpc: (orchestrator: unknown, store: unknown) => void } };
  new Function('require', 'module', 'exports', compiled.outputFiles[0].text)((id: string) => {
    if (id === 'electron') return { ipcMain: { handle: (_channel: string, callback: typeof handler) => { handler = callback; } } };
    if (id === 'node:os') return { ...os, homedir: () => root };
    if (id === 'cairnly-runtime-bindings/api') return runtimeApi;
    if (id === 'cairnly-runtime-bindings/node') return bindings;
    return require(id);
  }, module, module.exports);
  const values: Record<string, unknown> = { workspaces: [], recentFolders: [], currentFolder: '/original', pendingOpenWorkspacePath: '/external-pending' };
  const requests: Array<{ url: string; body: any }> = [];
  const connection = { runtimeUrl: 'http://local.test', generation: 4, connected: true };
  const owner = { accountId: 'alice', runtimeUrl: connection.runtimeUrl, generation: 4 };
  let current = true;
  let focused = 'original';
  const attachments: Array<{ root: string; url: string; label: string; options: unknown }> = [];
  const bootstrapCalls: string[] = [];
  const orchestrator = {
    ensureAppRuntime: async () => { bootstrapCalls.push('boot'); return { authenticated: true, runtimeUrl: connection.runtimeUrl }; },
    getLocalRuntimeConnection: () => connection,
    captureWorkspaceAttachmentScope: (_kind: string, accountId: string) => {
      if (accountId !== 'alice') throw new Error('account superseded');
      return () => current;
    },
    initializeForWorkspace: async (root: string, _force: boolean, label: string, options: unknown) => {
      focused = 'created'; attachments.push({ root, url: connection.runtimeUrl, label, options }); return { workspaceId: 'created' };
    },
    activateWorkspace: async () => { focused = 'created'; return { workspaceId: 'created', runtimeUrl: connection.runtimeUrl }; },
    attachLocalWorkspace: async (root: string, url: string, label: string, isCurrent: () => boolean, options: unknown) => {
      if (!isCurrent()) throw new Error('superseded');
      attachments.push({ root, url, label, options }); return { workspaceId: 'created' };
    },
  };
  const fetch = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.json();
    requests.push({ url: request.url, body });
    if (request.url.endsWith('/exploration/apply')) {
      await mkdir(join(body.workspace_root, '.cairnly'), { recursive: true });
      await writeFile(join(body.workspace_root, '.cairnly/skills.json'), JSON.stringify({ skills: [{ runtimeSource: 'yaml', item_id: 'example/skill', display_name: 'Example' }] }));
    }
    return Response.json({ ok: true, files: [] });
  });
  module.exports.registerExplorationWorkspaceIpc(orchestrator, { get: (key: string) => values[key], set: (key: string, value: unknown) => { values[key] = value; } });
  return { root, values, requests, connection, owner, attachments, bootstrapCalls, fetch, orchestrator,
    focused: () => focused, revoke: () => { current = false; },
    create: (request: unknown = { category: 'general', owner }) => handler({}, request),
  };
}

test('starter-pack creation registers and installs on its captured Runtime without taking focus', async t => {
  const context = await setup(t);
  // Also reports template skills that couldn't be installed, or need a newer Cairnly (none here), for the warning toasts.
  assert.deepEqual(await context.create(), { workspaceId: 'created', unavailableSkills: [], upgradeRequiredSkills: [] });
  assert.equal(context.focused(), 'original');
  assert.equal(context.values.currentFolder, '/original');
  assert.deepEqual(context.bootstrapCalls, [], 'Creation cannot boot or reconnect another Runtime');
  assert.equal(context.attachments.length, 1);
  assert.deepEqual(context.attachments[0].options, { explorationCategory: 'general' });
  assert.deepEqual(context.requests.map(request => request.url), ['http://local.test/api/workspace-templates/exploration/apply', 'http://local.test/api/skills/install']);
  assert.equal(context.requests[1].body.workspace_id, 'created');
});

test('background starter-pack attachment preserves a pending external folder choice', async t => {
  const context = await setup(t);
  await context.create();
  assert.equal(context.values.pendingOpenWorkspacePath, '/external-pending');
});

test('stale starter-pack ownership is rejected before files or requests are created', async t => {
  const context = await setup(t);
  for (const owner of [undefined, { ...context.owner, accountId: 'bob' }, { ...context.owner, runtimeUrl: 'http://remote.test' }, { ...context.owner, generation: 3 }]) {
    await assert.rejects(context.create({ category: 'general', owner }), /owner|superseded/i);
  }
  assert.deepEqual(context.requests, []);
  assert.deepEqual(await readdir(context.root), []);
});

for (const change of ['logout', 'disconnect', 'restart', 'new-url']) {
  test(`starter-pack completion after ${change} preserves files without publishing or installing into a replacement`, async t => {
    const context = await setup(t);
    context.fetch.mock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const body = await request.json();
      context.requests.push({ url: request.url, body });
      await writeFile(join(body.workspace_root, 'AGENTS.md'), 'Saved starter pack');
      if (change === 'logout') context.revoke();
      if (change === 'disconnect') context.connection.connected = false;
      if (change === 'restart') context.connection.generation += 1;
      if (change === 'new-url') context.connection.runtimeUrl = 'http://replacement.test';
      return Response.json({ ok: true, files: ['AGENTS.md'] });
    });
    await assert.rejects(context.create(), /Workspace setup did not finish.*Reopen that folder/);
    assert.equal(context.requests.length, 1);
    assert.deepEqual(await readdir(context.requests[0].body.workspace_root), ['AGENTS.md']);
    assert.deepEqual(context.attachments, []);
    assert.equal(context.values.currentFolder, '/original');
    assert.equal(context.focused(), 'original');
  });
}

test('a revoked account between registration and manifest installation sends no skill requests', async t => {
  const context = await setup(t);
  context.orchestrator.attachLocalWorkspace = async () => { context.revoke(); return { workspaceId: 'created' }; };
  await assert.rejects(context.create(), /Workspace setup did not finish/);
  assert.equal(context.requests.length, 1);
  assert.equal(context.values.currentFolder, '/original');
});
