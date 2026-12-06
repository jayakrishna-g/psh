import assert from 'node:assert/strict';
import test from 'node:test';

import {
  controlMasterArgs,
  controlPathDir,
  controlPathPattern,
  ensureControlPathDir,
  exitControlMasterArgs,
  sshCompressionArgs,
  sshKeepAliveArgs,
} from '../src/main/ssh/controlmaster.ts';

test('SSH keepalive sends encrypted request-response heartbeats during idle periods', () => {
  assert.deepEqual(sshKeepAliveArgs(), [
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ]);
});

test('SSH compression is explicit for every potential ControlMaster owner', () => {
  assert.deepEqual(sshCompressionArgs(), ['-o', 'Compression=yes']);
});

test('ControlMaster sockets are separated by SSH alias and explicit identity', () => {
  const first = controlPathPattern({
    target: 'gpu-host',
    identityFile: '~/.ssh/id_first',
  });
  const secondIdentity = controlPathPattern({
    target: 'gpu-host',
    identityFile: '~/.ssh/id_second',
  });
  const secondAlias = controlPathPattern({
    target: 'gpu-host-via-bastion',
    identityFile: '~/.ssh/id_first',
  });

  assert.notEqual(first, secondIdentity);
  assert.notEqual(first, secondAlias);
  assert.match(first, /[a-f0-9]{16}-%C$/);
  assert.deepEqual(
    controlMasterArgs({ target: 'gpu-host', identityFile: '~/.ssh/id_first' }),
    process.platform === 'win32' ? [] : [
      '-o', 'ControlMaster=auto',
      '-o', `ControlPath=${first}`,
      '-o', 'ControlPersist=10m',
    ],
  );
});

test('ControlMaster socket paths fit the macOS Unix socket limit', {
  skip: process.platform === 'win32',
}, () => {
  const pattern = controlPathPattern({
    target: 'gpu-host',
    identityFile: '~/.ssh/id_first',
  });
  const expandedPath = `${pattern.replace('%C', 'f'.repeat(40))}.${'x'.repeat(20)}`;

  assert.match(controlPathDir(), /^\/tmp\/cairnly-ssh-[a-z0-9]+$/);
  assert.ok(
    Buffer.byteLength(expandedPath) <= 103,
    `expanded ControlPath is too long: ${expandedPath}`,
  );
});

test('ControlMaster socket directory is private and user-owned', {
  skip: process.platform === 'win32',
}, async () => {
  await ensureControlPathDir();
  const { lstat } = await import('node:fs/promises');
  const entry = await lstat(controlPathDir());

  assert.equal(entry.isDirectory(), true);
  assert.equal(entry.isSymbolicLink(), false);
  assert.equal(entry.mode & 0o077, 0);
  if (typeof process.getuid === 'function') {
    assert.equal(entry.uid, process.getuid());
  }
});

test('ControlMaster shutdown addresses the same non-default SSH port', () => {
  const args = exitControlMasterArgs({
    target: 'dev@example.test',
    sshPort: 22022,
    identityFile: '~/.ssh/id_remote',
  });

  assert.deepEqual(args.slice(-6), [
    '-p',
    '22022',
    '-O',
    'exit',
    '--',
    'dev@example.test',
  ]);
  assert.match(args[1] ?? '', /ControlPath=.*[a-f0-9]{16}-%C$/);
});
