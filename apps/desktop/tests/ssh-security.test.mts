import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { terminalSessionArgs } from '../src/main/ssh/terminal-session.js';
import { listSshAliases, resolveSshHost } from '../src/main/ssh/config.ts';
import { SSHTunnelManager } from '../src/main/ssh/tunnel-manager.ts';
import {
  parseAddRemoteWorkspaceRequest,
  parseListSshHostsRequest,
  parseSshIdRequest,
  parseSshPickerConnectRequest,
  parseSshPickerSaveRequest,
  parseSshSessionIdRequest,
} from '../src/main/ssh/ipc-validation.ts';
import {
  isValidSshConfigAlias,
  normalizeSshConnectionIdentity,
} from '../src/main/ssh/validation.ts';

test('SSH connection identity normalizes valid values and rejects option injection', () => {
  assert.deepEqual(
    normalizeSshConnectionIdentity({
      host: ' remote.example ',
      user: ' developer ',
      sshPort: 22022,
      identityFile: ' ~/.ssh/id build ',
    }),
    {
      host: 'remote.example',
      user: 'developer',
      sshPort: 22022,
      identityFile: '~/.ssh/id build',
      target: 'developer@remote.example',
    },
  );
  assert.equal(isValidSshConfigAlias('build-node'), true);
  assert.equal(isValidSshConfigAlias('-oProxyCommand=bad'), false);
  assert.throws(
    () => normalizeSshConnectionIdentity({ configAlias: '-oProxyCommand=bad' }),
    /config alias contains unsupported characters/,
  );
  assert.throws(
    () => normalizeSshConnectionIdentity({ host: 'remote.example\n-oProxyCommand=bad' }),
    /host contains unsupported characters/,
  );
  assert.throws(
    () => normalizeSshConnectionIdentity({ host: 'remote.example', user: 'dev@other' }),
    /user must not contain a host separator/,
  );
  assert.throws(
    () => normalizeSshConnectionIdentity({ host: 'remote.example', sshPort: 65_536 }),
    /integer between 1 and 65535/,
  );
});

test('SSH identity files remain argv data while control characters are rejected', () => {
  const identityFile = '~/.ssh/id key;$(touch should-not-run)';
  const normalized = normalizeSshConnectionIdentity({
    host: 'remote.example',
    user: 'developer',
    identityFile,
  });
  assert.equal(normalized.identityFile, identityFile);

  const args = terminalSessionArgs({
    host: 'remote.example',
    user: 'developer',
    identityFile,
  }, 12345, 'test');
  assert.equal(
    args[args.indexOf('-i') + 1],
    identityFile.replace(/^~/, process.env.HOME ?? homedir()),
  );
  assert.throws(
    () => normalizeSshConnectionIdentity({
      host: 'remote.example',
      identityFile: '~/.ssh/id\n-oProxyCommand=bad',
    }),
    /identity file contains unsupported characters/,
  );
});

test('SSH IPC request parsers validate renderer payload shapes', () => {
  assert.deepEqual(parseListSshHostsRequest(undefined), {});
  assert.deepEqual(parseListSshHostsRequest({ configPath: '~/.ssh/config' }), {
    configPath: '~/.ssh/config',
  });
  assert.deepEqual(parseSshIdRequest({ id: 'ws_123456789abc' }), {
    id: 'ws_123456789abc',
  });
  assert.deepEqual(parseSshSessionIdRequest({ sessionId: 'picker-session' }), {
    sessionId: 'picker-session',
  });
  assert.deepEqual(parseSshPickerConnectRequest({
    host: '',
    user: '',
    port: 22022,
    configAlias: 'build-node',
  }), {
    host: '',
    user: '',
    port: 22022,
    configAlias: 'build-node',
  });
  assert.deepEqual(parseSshPickerSaveRequest({
    sessionId: 'picker-session',
    label: '',
    remoteRoot: '/workspace/project',
  }), {
    sessionId: 'picker-session',
    label: '',
    remoteRoot: '/workspace/project',
  });
  assert.deepEqual(parseAddRemoteWorkspaceRequest({
    label: 'Project',
    host: 'remote.example',
    user: 'developer',
    port: 22,
    remoteRoot: '/workspace/project',
  }), {
    label: 'Project',
    host: 'remote.example',
    user: 'developer',
    port: 22,
    remoteRoot: '/workspace/project',
  });

  assert.throws(() => parseListSshHostsRequest({ configPath: 42 }), /configPath must be a string/);
  assert.throws(() => parseSshIdRequest(null), /must be an object/);
  assert.throws(() => parseSshIdRequest({ id: '' }), /id cannot be empty/);
  assert.throws(
    () => parseSshPickerConnectRequest({ host: 'remote.example', user: 'developer', port: '22' }),
    /port must be an integer/,
  );
  assert.throws(
    () => parseSshPickerSaveRequest({
      sessionId: 'picker-session',
      label: 'Project',
      remoteRoot: 42,
    }),
    /remoteRoot must be a string/,
  );
});

test('generic SSH commands terminate options and defer host-key policy to OpenSSH config', () => {
  const args = terminalSessionArgs({
    host: 'remote.example',
    user: 'developer',
    sshPort: 22022,
  }, 12345, 'test');

  assert.deepEqual(args.slice(-3, -1), ['--', 'developer@remote.example']);
  assert.equal(args.includes('StrictHostKeyChecking=accept-new'), false);
  assert.equal(args.includes('StrictHostKeyChecking=no'), false);
  assert.equal(args.includes('ServerAliveInterval=15'), true);
  assert.equal(args.includes('ServerAliveCountMax=3'), true);
  assert.equal(args.includes('Compression=yes'), true);
});

test('SSH connection requests do not retain credentials from obsolete password payloads', () => {
  const identity = { host: 'remote.example', user: 'developer', port: 22 };
  const password = 'must-not-enter-connection-metadata';
  assert.deepEqual(parseSshPickerConnectRequest({ ...identity, password }), identity);
  assert.deepEqual(parseAddRemoteWorkspaceRequest({
    ...identity, password, label: 'Project', remoteRoot: '/workspace/project',
  }), { ...identity, label: 'Project', remoteRoot: '/workspace/project' });
});

test('SSH config discovery filters unsafe aliases before invoking ssh', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-ssh-config-security-'));
  const configPath = join(root, 'config');
  try {
    await writeFile(configPath, [
      'Host build-node',
      'Host -oProxyCommand=bad',
      'Host wildcard-*',
      'Host second-node another-node',
      '',
    ].join('\n'));

    assert.deepEqual(
      await listSshAliases(configPath),
      ['build-node', 'second-node', 'another-node'],
    );
    assert.equal(await resolveSshHost('-oProxyCommand=bad'), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('SSH tunnel validation fails before spawning for an invalid remote port', async () => {
  const manager = new SSHTunnelManager({ healthCheckIntervalMs: 0 });
  await assert.rejects(
    () => manager.connect({
      id: 'invalid-port',
      host: 'remote.example',
      user: 'developer',
      remotePort: 0,
    }),
    /remote runtime port must be an integer between 1 and 65535/,
  );
});
