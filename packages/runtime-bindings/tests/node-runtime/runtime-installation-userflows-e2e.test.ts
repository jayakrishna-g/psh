import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { io, type Socket } from 'socket.io-client';
import { createLocalRuntimeCliAdapter } from '../../src/node-runtime/runtime-cli.js';
import { budget } from '../helpers/deadlines.js';

const exec = promisify(execFile);
const stack = resolve(import.meta.dirname, '../../../..');
const runtime = join(stack, 'apps', 'runtime');
const python = join(runtime, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const dbHelper = resolve(import.meta.dirname, '../helpers/installation-database.py');
// events.once only needs on/once/off, which socket.io's emitter has; its types
// accept Node's EventEmitter alone.
const onceSocket = (socket: Socket, event: string, signal: AbortSignal) =>
  once(socket as unknown as EventEmitter, event, { signal });

for (const scenario of ['fresh', '0001', '0002', '0003', 'active-reinstall']) {
  test(`installation permits workspace, chat and socket flows (${scenario})`, {
    skip: process.env.CAIRNLY_RUN_RUNTIME_CLI_E2E !== '1',
    timeout: budget(process.platform === 'win32' ? 240_000 : 120_000),
  }, async t => {
    const previousNoReload = process.env.CAIRNLY_RUNTIME_NO_RELOAD;
    process.env.CAIRNLY_RUNTIME_NO_RELOAD = '1';
    t.after(() => {
      if (previousNoReload === undefined) delete process.env.CAIRNLY_RUNTIME_NO_RELOAD;
      else process.env.CAIRNLY_RUNTIME_NO_RELOAD = previousNoReload;
    });
    const root = await mkdtemp(join(tmpdir(), 'cairnly-install-userflow-'));
    const database = join(root, 'data', 'install-user', 'cairnly.db');
    const env: NodeJS.ProcessEnv = {
      CAIRNLY_HOME: join(root, 'home'), CAIRNLY_DATA_DIR: join(root, 'data'),
      CAIRNLY_RUNTIME_HOME: join(root, 'runtime'), CAIRNLY_LOG_DIR: join(root, 'logs'),
      DB_PATH: database, AUTH_PATH: join(root, 'auth.json'),
      CAIRNLY_RUNTIME_INSTANCE_DIR: join(root, 'runtime', 'test-instance'),
      CAIRNLY_RUNTIME_INSTANCE_ID: 'installation-userflow', CAIRNLY_RUNTIME_CLIENT_UID: 'installation-userflow',
      CAIRNLY_VARIANT_FILE: join(stack, 'variant.dev.json'), CAIRNLY_RUNTIME_NO_RELOAD: '1',
      // Use production Alembic startup, not development create_all.
      DEV_MODE: 'false', LOAD_INFRA_ENV: '0',
      PYTHONPATH: [runtime, join(stack, 'packages', 'cairnly-sdk')].join(delimiter),
      UV_PROJECT_ENVIRONMENT: join(runtime, '.venv'), UV_NO_SYNC: '1', UV_OFFLINE: '1',
      UV_CACHE_DIR: join(root, 'uv-cache'),
    };
    for (const key of ['API_GATEWAY_URL', 'REGISTRY_URL', 'SUPABASE_URL',
      'WEB_CLIENT_BFF_URL', 'INTERNET_PROBE_URL']) {
      env[key] = env[`RUNTIME_${key}`] = 'http://127.0.0.1:1';
    }
    env.SUPABASE_ANON_KEY = env.RUNTIME_SUPABASE_ANON_KEY = 'installation-userflow-anon-key';
    async function db(action: string, revision?: string) {
      const result = await exec(python, [dbHelper, root, database, action, ...(revision ? [revision] : [])],
        { env: { ...process.env, ...env }, timeout: budget(30_000) });
      return JSON.parse(result.stdout);
    }
    let previousUrl: string | undefined;
    let repairs = 0;
    let complete = false;
    const adapter = createLocalRuntimeCliAdapter({
      devSourceRun: true, repoRuntimeDir: runtime, scopeUserId: 'install-user',
      expectedRuntimeVariant: 'dev', runtimeBinaryEnv: env,
      async repairRuntime(reason) {
        assert.equal(reason, 'fresh_install');
        repairs++;
        if (previousUrl) {
          await assert.rejects(fetch(previousUrl + '/health', { signal: AbortSignal.timeout(2_000) }));
          if (scenario === 'active-reinstall') assert.equal((await db('downgrade')).revision, '0003');
        }
        // Downloading binaries has separate tests. Keep this executable and
        // exercise the real stop/repair/start contract with production storage.
      },
    });
    t.after(async () => {
      try { await adapter.stop(); }
      finally { adapter.closeStatusMonitor?.(); }
      if (complete) await rm(root, { recursive: true, force: true });
    });
    t.diagnostic(`Isolated installation fixture: ${root}`);
    if (scenario.startsWith('000')) assert.equal((await db('seed', scenario)).revision, scenario);
    let url = await adapter.freshInstallAndStart();
    const initial = await adapter.status();
    assert.equal(initial.ready, true);
    assert.ok(initial.pid && initial.authToken);
    const migrated = await db('inspect');
    assert.equal(migrated.revision, migrated.head);
    assert.equal(migrated.integrity, 'ok');
    assert.equal((await fetch(url + '/api/workspaces')).status, 401);
    async function api(path: string, method = 'GET', body?: unknown) {
      const response = await fetch(url + path, { method,
        headers: { Authorization: `Bearer ${adapter.authToken()}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 200, `${method} ${path}: ${await response.clone().text()}`);
      return response.json();
    }
    const project = join(root, 'project with spaces');
    await mkdir(project);
    const workspace = await api('/api/workspaces', 'POST', { workspace_root: project });
    assert.ok((await api('/api/workspaces')).some((item: any) => item.workspace_id === workspace.workspace_id));
    assert.equal(await realpath((await api(`/api/workspaces/${workspace.workspace_id}`)).workspace_root), await realpath(project));
    const chats = `/api/workspaces/${workspace.workspace_id}/chats`;
    const chat = await api(chats, 'POST', { title: 'Created after installation' });
    assert.equal((await api(`${chats}/${chat.chat_id}`)).title, chat.title);
    await api(`${chats}/${chat.chat_id}`, 'PATCH', { title: 'Keep across reinstall' });
    const transcript = join(root, 'data', 'install-user', 'workspaces', workspace.workspace_id, 'chats', chat.chat_id, 'segment-000.jsonl');
    const original = await readFile(transcript);
    async function socketFlow() {
      const socket = io(url, { autoConnect: false, reconnection: false, transports: ['websocket'],
        auth: { token: adapter.authToken() }, timeout: 5_000 });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        const connected = Promise.race([onceSocket(socket, 'connect', controller.signal),
          onceSocket(socket, 'connect_error', controller.signal).then(([error]) => { throw error; })]);
        socket.connect();
        await connected;
        const ack = await socket.timeout(5_000).emitWithAck('join_chat', { chat_id: chat.chat_id });
        assert.equal(ack.status, 'joined');
        assert.deepEqual(ack.queued_prompts, []);
        const snapshot = onceSocket(socket, 'background_tasks', controller.signal);
        const synced = await socket.timeout(5_000).emitWithAck('sync_background_tasks', { chat_id: chat.chat_id });
        assert.equal(synced.status, 'ok');
        const [payload] = await snapshot;
        assert.equal(payload.chat_id, chat.chat_id);
        assert.deepEqual(payload.tasks, []);
      } finally { socket.disconnect(); controller.abort(); clearTimeout(timer); }
    }
    await socketFlow();
    previousUrl = url;
    url = scenario === 'active-reinstall' ? await adapter.freshInstallAndStart() : await adapter.restart();
    const restarted = await adapter.status();
    assert.notEqual(restarted.pid, initial.pid);
    assert.notEqual(restarted.authToken, initial.authToken);
    assert.equal((await fetch(url + '/api/workspaces', { headers: { Authorization: `Bearer ${initial.authToken}` } })).status, 401);
    assert.equal((await api(chats))[0].title, 'Keep across reinstall');
    assert.deepEqual(await readFile(transcript), original);
    const finalDb = await db('inspect');
    assert.equal(finalDb.revision, finalDb.head);
    assert.equal(finalDb.integrity, 'ok');
    if (scenario !== 'fresh') assert.ok((await readdir(join(root, 'data', 'install-user'))).some(name => name.includes('.pre-migration-')));
    await socketFlow();
    const next = await api(chats, 'POST', { title: 'New chat after restart' });
    assert.notEqual(next.chat_id, chat.chat_id);
    await api(`${chats}/${next.chat_id}`, 'DELETE');
    assert.equal((await api(chats)).length, 1);
    assert.equal(repairs, scenario === 'active-reinstall' ? 2 : 1);
    await adapter.stop();
    assert.equal((await adapter.status()).running, false);
    complete = true;
  });
}
