import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createSSHConnectionLog,
  flushSSHConnectionLog,
  readSSHConnectionLog,
  writeSSHConnectionLog,
} from '../src/main/ssh/connection-log.ts';

test('SSH connection logs are private ordered JSON lines', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cairnly-ssh-connection-log-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const path = await createSSHConnectionLog(directory, {
    hostId: 'host/example:test',
    label: 'Build node',
    host: 'build.example.test',
    user: 'developer',
    port: 22,
    operationGeneration: 3,
    workspaceIds: ['ws_one'],
  });
  assert.ok(path);

  void writeSSHConnectionLog(path, 'info', 'connection.state', { status: 'connecting' });
  void writeSSHConnectionLog(path, 'info', 'bootstrap.progress', { phase: 'checking' });
  await flushSSHConnectionLog(path);

  const records = (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { event: string; detail: Record<string, unknown> });
  assert.deepEqual(records.map((record) => record.event), [
    'connection.started',
    'connection.state',
    'bootstrap.progress',
  ]);
  assert.equal(records[0]?.detail.address, 'developer@build.example.test:22');
  // Windows ACLs are not represented by Node's emulated POSIX mode bits.
  if (process.platform !== 'win32') {
    assert.equal((await stat(path)).mode & 0o077, 0, 'connection logs must not be group/world-readable');
  }
});

test('SSH connection log reads flush queued writes and return complete bounded tail lines', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cairnly-ssh-connection-log-read-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const path = await createSSHConnectionLog(directory, {
    hostId: 'host/read-test',
    label: 'Read test',
    host: 'read.example.test',
    user: 'developer',
    port: 22,
    operationGeneration: 1,
    workspaceIds: ['ws_read'],
  });
  assert.ok(path);

  for (let index = 0; index < 8; index += 1) {
    void writeSSHConnectionLog(path, 'info', 'connection.sample', { index });
  }
  const full = await readSSHConnectionLog(path);
  assert.match(full.content, /"index":7/);
  assert.equal(full.truncated, false);
  assert.equal(full.sizeBytes, Buffer.byteLength(full.content));

  const tail = await readSSHConnectionLog(path, 300);
  assert.equal(tail.truncated, true);
  const records = tail.content.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(records.length > 0);
  assert.equal(records.at(-1)?.detail.index, 7);
});
