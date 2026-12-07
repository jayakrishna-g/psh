import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPtySpawnSpec } from '../src/main/pty/pty-spawn.js';
import { SSH_AUTHENTICATION_READY_SEQUENCE } from '../src/shared/terminal-types.js';

// Pin the platform: these assert the POSIX spawn shape, and `pnpm test:ci --only=ssh:desktop`
// also runs on Windows, where ssh-executable-windows.test.mts covers win32.
function decodeOctalPrintf(value: string): string {
  const bytes = [...value.matchAll(/\\([0-7]{3})/g)].map((match) => Number.parseInt(match[1], 8));
  return Buffer.from(bytes).toString('utf8');
}

test('SSH authentication PTY is interactive and emits the ready sequence after login', () => {
  const spec = buildPtySpawnSpec({
    type: 'ssh',
    host: 'remote.internal',
    user: 'jay',
    port: 2202,
    identityFile: '~/.ssh/id_ed25519',
    sessionMode: 'authentication',
  }, { HOME: '/Users/jay', SHELL: '/bin/zsh' }, 'darwin');

  assert.equal(spec.command, 'ssh');
  assert.equal(spec.cwd, '/Users/jay');
  assert.ok(spec.args.includes('-tt'));
  assert.ok(spec.args.includes('BatchMode=no'));
  assert.ok(!spec.args.includes('BatchMode=yes'));
  assert.ok(spec.args.includes('ServerAliveInterval=15'));
  assert.ok(spec.args.includes('ServerAliveCountMax=3'));
  assert.ok(spec.args.includes('Compression=yes'));
  assert.deepEqual(spec.args.slice(spec.args.indexOf('-i'), spec.args.indexOf('-i') + 2), [
    '-i',
    '/Users/jay/.ssh/id_ed25519',
  ]);
  assert.deepEqual(spec.args.slice(spec.args.indexOf('-p'), spec.args.indexOf('-p') + 2), ['-p', '2202']);

  const terminator = spec.args.indexOf('--');
  assert.ok(terminator > 0);
  assert.equal(spec.args[terminator + 1], 'jay@remote.internal');
  const remoteCommand = spec.args[terminator + 2];
  assert.match(remoteCommand, /stty -echo/);
  assert.match(remoteCommand, /exec cat >\/dev\/null/);
  const encodedMarker = remoteCommand.match(/printf '([^']+)'/)?.[1];
  assert.ok(encodedMarker);
  assert.equal(decodeOctalPrintf(encodedMarker), SSH_AUTHENTICATION_READY_SEQUENCE);
});

test('ordinary SSH terminals still open a login shell', () => {
  const spec = buildPtySpawnSpec({
    type: 'ssh',
    host: 'remote.internal',
    user: 'jay',
    port: 22,
    cwd: '/workspace/project',
  }, { HOME: '/Users/jay', SHELL: '/bin/zsh' }, 'darwin');

  assert.ok(!spec.args.includes('BatchMode=no'));
  assert.match(spec.args.at(-1) ?? '', /cd '\/workspace\/project' && exec \$\{SHELL:-\/bin\/zsh\} -il/);
});
