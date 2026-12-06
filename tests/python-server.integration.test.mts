import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startPythonServer } from './fixtures/python-server.mjs';
import { budget } from '../packages/runtime-bindings/tests/helpers/deadlines.js';

test('fixture stop closes descendant listeners and releases their database before resolving', { timeout: budget(25_000) }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-fixture-stop-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const server = await startPythonServer(t, new URL('./fixtures/python-server-tree.py', import.meta.url), {
    FIXTURE_DATABASE: join(root, 'index.db'),
  });
  await server.stop();
  const listening = await new Promise<boolean>(resolve => {
    const socket = connect(Number(new URL(server.url).port), '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
  assert.equal(listening, false, 'the launcher exited but its serving child is still running');
  await rm(root, { recursive: true });
});
