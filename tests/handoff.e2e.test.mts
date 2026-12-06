/**
 * Hand-off between two real Runtime daemons.
 *
 * Starts two Runtimes ("This Mac" and "devbox") with test-owned data roots and
 * drives Electron main's HandoffService against them over real HTTP: the
 * target chooses where each project goes, archives stream between the two
 * daemons, and Chats move with their history. SSH transport and the native
 * shell are replaced by the Runtimes' loopback URLs; everything the hand-off
 * itself does runs for real (Git, tar, SQLite, the Chat files).
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { configureRuntimeClientIdentity, runtimeClientIdentity } from 'cairnly-runtime-bindings/client-identity';
import { HandoffService } from '../apps/desktop/src/main/services/handoff/handoff-service.ts';
import type { HandoffStartRequest } from '../apps/desktop/src/shared/handoff-types.ts';

const RUNTIME = fileURLToPath(new URL('../apps/runtime/', import.meta.url));
const SDK = fileURLToPath(new URL('../packages/cairnly-sdk/', import.meta.url));
const PYTHON = process.env.CAIRNLY_TEST_PYTHON
  ?? join(RUNTIME, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** A real Runtime daemon on a test-owned data root. */
async function startRuntime(t: TestContext, home: string) {
  const port = await freePort();
  mkdirSync(home, { recursive: true });
  const child = spawn(PYTHON, ['-m', 'local_runtime', 'serve', '--port', String(port), '--user-id', 'alice'], {
    cwd: RUNTIME,
    env: {
      ...process.env,
      LOAD_INFRA_ENV: '0',
      PYTHONPATH: [RUNTIME, SDK].join(delimiter),
      CAIRNLY_HOME: home,
      CAIRNLY_DATA_DIR: home,
      CAIRNLY_RUNTIME_HOME: join(home, 'runtime'),
      CAIRNLY_LOG_DIR: join(home, 'logs'),
      RUNTIME_USER_TIMEZONE: 'UTC',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let diagnostic = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { diagnostic = (diagnostic + chunk).slice(-8_192); });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  t.after(async () => {
    if (child.exitCode !== null || !child.pid) return;
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
      else process.kill(-child.pid, 'SIGTERM');
    } catch { /* already gone */ }
    await Promise.race([closed, delay(5_000)]);
  });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    assert.equal(child.exitCode, null, `Runtime exited during startup: ${diagnostic}`);
    try {
      const response = await fetch(`${url}/ready`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok && (await response.json()).ready === true) break;
    } catch { /* still starting */ }
    assert.ok(Date.now() < deadline, `Runtime did not become ready: ${diagnostic}`);
    await delay(250);
  }
  const health = await (await fetch(`${url}/health`)).json() as { version: string; variant: string };
  return { url, data: join(home, 'alice'), health };
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
  const text = await response.text();
  assert.ok(response.ok, `${init.method ?? 'GET'} ${url} → ${response.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

type Stored = { id: string; kind: 'local' | 'ssh'; label: string; workspaceRoot: string; spaceId: string };

test('hand-off moves Chats and projects between two real Runtimes and back', { timeout: 240_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-handoff-e2e-'));
  const identity = { ...runtimeClientIdentity() };
  t.after(() => {
    configureRuntimeClientIdentity(identity);
    rmSync(root, { recursive: true, force: true });
  });
  const [mac, devbox] = await Promise.all([
    startRuntime(t, join(root, 'home-mac')),
    startRuntime(t, join(root, 'home-devbox')),
  ]);
  configureRuntimeClientIdentity({ name: 'desktop', version: mac.health.version, variant: mac.health.variant });

  const register = async (runtimeUrl: string, workspaceRoot: string) => (await call<{ workspace_id: string }>(
    `${runtimeUrl}/api/workspaces`,
    { method: 'POST', body: JSON.stringify({ workspace_root: workspaceRoot, workspace_key: `test://${workspaceRoot}`, client_context: { host_client: 'desktop' } }) },
  )).workspace_id;
  const createChat = async (runtimeUrl: string, workspaceId: string, title: string) => (await call<{ chat_id: string }>(
    `${runtimeUrl}/api/workspaces/${workspaceId}/chats`, { method: 'POST', body: JSON.stringify({ title }) },
  )).chat_id;
  const messages = (runtimeUrl: string, workspaceId: string, chatId: string) =>
    call<unknown[]>(`${runtimeUrl}/api/workspaces/${workspaceId}/chats/${chatId}/messages`);

  // Desktop main stand-ins: two connected Spaces and their project records.
  const spaces = [
    { id: 'space_local', name: 'This Mac', kind: 'local', connected: true, runtimeUrl: mac.url, generation: 1, connection: null },
    { id: 'space_dev', name: 'devbox', kind: 'ssh', connected: true, runtimeUrl: devbox.url, generation: 1, connection: { host: 'devbox', user: 'alice', port: 22 } },
  ];
  const stored: Stored[] = [];
  const service = new HandoffService({
    spaces: { getSnapshot: () => ({ activeSpaceId: 'space_local', spaces }) as never },
    workspaces: () => stored as never,
    orchestrator: {
      captureWorkspaceAttachmentScope: () => () => true,
      attachLocalWorkspace: async (folder, runtimeUrl, label, shouldPersist) => {
        assert.ok(shouldPersist());
        const id = await register(runtimeUrl, folder);
        stored.push({ id, kind: 'local', label, workspaceRoot: folder, spaceId: 'space_local' });
        return { workspaceId: id };
      },
    },
    ssh: {
      addWorkspace: async (config, options) => {
        assert.ok(options.shouldPersist());
        const id = await register(devbox.url, config.remoteRoot);
        stored.push({ id, kind: 'ssh', label: config.label, workspaceRoot: config.remoteRoot, spaceId: 'space_dev' });
        return { id };
      },
    },
  });
  const phases: string[] = [];
  service.on('progress', (progress) => { if (phases.at(-1) !== progress.phase) phases.push(progress.phase); });
  const toDevbox = (workspaceId: string, chatId: string, handoffId: string): HandoffStartRequest => ({
    handoffId,
    owner: { accountId: 'alice', runtimeUrl: mac.url, generation: 1 },
    source: { spaceId: 'space_local', runtimeUrl: mac.url, generation: 1, workspaceId, chatId },
    target: { spaceId: 'space_dev', runtimeUrl: devbox.url, generation: 1 },
    archiveSource: true,
  });
  const toMac = (workspaceId: string, chatId: string, handoffId: string): HandoffStartRequest => ({
    handoffId,
    owner: { accountId: 'alice', runtimeUrl: devbox.url, generation: 1 },
    source: { spaceId: 'space_dev', runtimeUrl: devbox.url, generation: 1, workspaceId, chatId },
    target: { spaceId: 'space_local', runtimeUrl: mac.url, generation: 1 },
    archiveSource: true,
  });

  await t.test('a linked Git worktree goes to devbox and comes home with only new commits', async () => {
    const repo = join(root, 'projects', 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'e2e@example.test');
    git(repo, 'config', 'user.name', 'E2E');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(repo, 'src', 'parser.py'), "print('v1')\n");
    writeFileSync(join(repo, 'README.md'), '# demo\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'initial');
    const feature = join(root, 'projects', 'feature');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature/parser', feature);
    writeFileSync(join(feature, 'src', 'parser.py'), "print('v2')\n");
    git(feature, 'commit', '-q', '-am', 'parser v2');
    writeFileSync(join(feature, 'src', 'lexer.py'), 'tokens = []\n');
    writeFileSync(join(feature, 'README.md'), '# demo (wip)\n');
    mkdirSync(join(feature, 'node_modules', 'big'), { recursive: true });
    writeFileSync(join(feature, 'node_modules', 'big', 'index.js'), 'ignored');
    const featureHead = git(feature, 'rev-parse', 'HEAD');

    const workspaceId = await register(mac.url, feature);
    stored.push({ id: workspaceId, kind: 'local', label: 'demo', workspaceRoot: feature, spaceId: 'space_local' });
    const chatId = await createChat(mac.url, workspaceId, 'Port the parser');
    const now = new Date().toISOString();
    appendFileSync(join(mac.data, 'workspaces', workspaceId, 'chats', chatId, 'segment-000.jsonl'), [
      { kind: 'model_message', id: 'msg_user000001', ts: now, payload: { kind: 'request', parts: [{ part_kind: 'user-prompt', content: `Port ${feature}/src/parser.py`, timestamp: now }] }, ui: { created_at: now } },
      { kind: 'model_message', id: 'msg_reply00001', ts: now, payload: { kind: 'response', parts: [{ part_kind: 'text', content: 'Ported parser.py.' }], timestamp: now } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n');
    const before = await messages(mac.url, workspaceId, chatId);
    assert.equal(before.length, 2);

    const preflight = await service.preflight({
      accountId: 'alice',
      source: { spaceId: 'space_local', runtimeUrl: mac.url, generation: 1, workspaceId },
      target: { spaceId: 'space_dev', runtimeUrl: devbox.url, generation: 1 },
    });
    assert.equal(preflight.mode, 'create');
    assert.equal(preflight.returning, false);
    assert.equal(preflight.projectName, 'feature');
    assert.ok(preflight.destinationPath.startsWith(join(realpathSync(devbox.data), 'handoff-projects') + sep));

    phases.length = 0;
    const out = await service.start(toDevbox(workspaceId, chatId, 'out'));
    assert.deepEqual(phases, ['preparing', 'packing', 'transferring', 'unpacking', 'registering', 'moving-chat', 'finishing']);
    assert.equal(out.workspaceRoot, preflight.destinationPath);
    assert.equal(out.chatId, chatId);
    assert.equal(out.files, 4);
    const remote = out.workspaceRoot;
    assert.equal(git(remote, 'rev-parse', 'HEAD'), featureHead);
    assert.equal(git(remote, 'symbolic-ref', '--short', 'HEAD'), 'feature/parser');
    assert.ok(statSync(join(remote, '.git')).isDirectory(), 'the worktree became a standalone repository');
    assert.equal(readFileSync(join(remote, 'README.md'), 'utf8'), '# demo (wip)\n');
    assert.ok(existsSync(join(remote, 'src', 'lexer.py')));
    assert.ok(!existsSync(join(remote, 'node_modules')), 'ignored files stay behind');
    assert.equal((await messages(devbox.url, out.workspaceId, out.chatId)).length, 2);
    const moved = await call<{ title: string; metadata: Record<string, any> }>(`${devbox.url}/api/workspaces/${out.workspaceId}/chats/${out.chatId}`);
    assert.equal(moved.title, 'Port the parser');
    assert.equal(moved.metadata.handoff.from_space, 'This Mac');
    const archived = await call<Array<{ chat_id: string }>>(`${mac.url}/api/chats/archived?workspace_id=${workspaceId}`);
    assert.ok(archived.some((row) => row.chat_id === chatId), 'the original Chat is in the recycle bin');

    writeFileSync(join(remote, 'src', 'parser.py'), "print('v3 from devbox')\n");
    git(remote, 'add', '-A');
    git(remote, 'rm', '-qf', 'README.md');
    git(remote, 'commit', '-q', '-m', 'devbox work');
    const remoteHead = git(remote, 'rev-parse', 'HEAD');
    writeFileSync(join(remote, 'NOTES.md'), 'uncommitted on devbox\n');

    const back = await service.start(toMac(out.workspaceId, out.chatId, 'back'));
    assert.equal(back.mode, 'update');
    assert.equal(back.workspaceRoot, realpathSync(feature), 'the project went home to its original folder');
    assert.equal(back.workspaceId, workspaceId, 'the original project registration is reused');
    assert.notEqual(back.chatId, chatId, 'the archived original keeps its ID');
    assert.equal(git(feature, 'rev-parse', 'HEAD'), remoteHead);
    assert.equal(git(repo, 'rev-parse', 'feature/parser'), remoteHead);
    assert.equal(readFileSync(join(feature, 'src', 'parser.py'), 'utf8'), "print('v3 from devbox')\n");
    assert.ok(!existsSync(join(feature, 'README.md')), 'a file deleted on devbox is gone here');
    assert.ok(existsSync(join(feature, 'node_modules', 'big', 'index.js')), 'ignored files here are kept');
    assert.equal(git(feature, 'status', '--porcelain'), '?? NOTES.md');
    assert.equal(back.backups.length, 1, 'the earlier uncommitted README edit was saved');
    assert.match(git(feature, 'show', `${back.backups[0]}:README.md`), /wip/);
    assert.equal((await messages(mac.url, workspaceId, back.chatId)).length, 2);
  });

  await t.test('a plain folder goes out and back, backing up local edits it replaces', async () => {
    const notes = join(root, 'projects', 'notes');
    mkdirSync(join(notes, 'drafts'), { recursive: true });
    writeFileSync(join(notes, 'plan.md'), '# plan\n');
    writeFileSync(join(notes, 'drafts', 'old.md'), 'old\n');
    const old = Date.now() / 1000 - 600;
    for (const file of ['plan.md', 'drafts/old.md']) utimesSync(join(notes, file), old, old);
    const workspaceId = await register(mac.url, notes);
    stored.push({ id: workspaceId, kind: 'local', label: 'notes', workspaceRoot: notes, spaceId: 'space_local' });
    const chatId = await createChat(mac.url, workspaceId, 'Notes');

    const out = await service.start(toDevbox(workspaceId, chatId, 'notes-out'));
    assert.equal(out.mode, 'create');
    assert.equal(out.files, 2);
    writeFileSync(join(out.workspaceRoot, 'plan.md'), '# plan, revised on devbox\n');
    rmSync(join(out.workspaceRoot, 'drafts', 'old.md'));
    writeFileSync(join(out.workspaceRoot, 'new.md'), 'new\n');
    writeFileSync(join(notes, 'drafts', 'old.md'), 'edited here meanwhile\n');

    const back = await service.start(toMac(out.workspaceId, out.chatId, 'notes-back'));
    assert.equal(back.mode, 'update');
    assert.equal(back.workspaceRoot, realpathSync(notes));
    assert.equal(readFileSync(join(notes, 'plan.md'), 'utf8'), '# plan, revised on devbox\n');
    assert.equal(readFileSync(join(notes, 'new.md'), 'utf8'), 'new\n');
    assert.ok(!existsSync(join(notes, 'drafts', 'old.md')), 'deleted on devbox, so deleted here');
    assert.equal(back.backups.length, 1);
    assert.equal(readFileSync(join(back.backups[0]!, 'drafts', 'old.md'), 'utf8'), 'edited here meanwhile\n');

    // Handing it out again updates the same copy on devbox.
    const again = await service.start(toDevbox(workspaceId, back.chatId, 'notes-again'));
    assert.equal(again.mode, 'update');
    assert.equal(again.workspaceRoot, out.workspaceRoot);
  });

  await t.test('a busy Chat is refused before anything moves', async () => {
    const folder = join(root, 'projects', 'busy');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'a.txt'), 'a\n');
    const workspaceId = await register(mac.url, folder);
    stored.push({ id: workspaceId, kind: 'local', label: 'busy', workspaceRoot: folder, spaceId: 'space_local' });
    const chatId = await createChat(mac.url, workspaceId, 'Busy');
    writeFileSync(join(mac.data, 'workspaces', workspaceId, 'chats', chatId, 'pending_interaction.json'), '{}');

    await assert.rejects(service.start(toDevbox(workspaceId, chatId, 'busy')), /Answer the pending approval/);
    const managed = join(devbox.data, 'handoff-projects');
    const copies = existsSync(managed) ? readdirSync(managed).flatMap((id) => readdirSync(join(managed, id))) : [];
    assert.ok(!copies.includes('busy'), 'no copy of the project was made');
    const chat = await call<{ status: string }>(`${mac.url}/api/workspaces/${workspaceId}/chats/${chatId}`);
    assert.equal(chat.status, 'active', 'the Chat stays where it was');
  });
});
