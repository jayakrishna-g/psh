import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPtySpawnSpec, terminalHomeDirectory } from '../src/main/pty/pty-spawn.ts';
import { terminalSessionArgs } from '../src/main/ssh/terminal-session.ts';
import { sshFailureNeedsInteractiveAuthentication } from '../src/main/ssh/service.ts';

test('a terminal starts in a directory that exists on Windows', () => {
  assert.equal(terminalHomeDirectory({ USERPROFILE: 'C:\\Users\\alice' }, 'win32'), 'C:\\Users\\alice');
  assert.equal(terminalHomeDirectory({ HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\alice' }, 'win32'), 'C:\\Users\\alice');
  assert.equal(terminalHomeDirectory({ SystemDrive: 'D:' }, 'win32'), 'D:\\');
  assert.equal(terminalHomeDirectory({}, 'win32'), 'C:\\');
});

test('POSIX terminal home behavior is unchanged', () => {
  assert.equal(terminalHomeDirectory({ HOME: '/Users/jay' }, 'darwin'), '/Users/jay');
  assert.equal(terminalHomeDirectory({}, 'linux'), '/');
});

test('the SSH authentication PTY gets a real working directory on Windows', () => {
  const spec = buildPtySpawnSpec(
    { type: 'ssh', host: '192.168.1.4', user: 'alice', port: 22, sessionMode: 'authentication' },
    { USERPROFILE: 'C:\\Users\\alice' }, 'win32',
  );
  assert.equal(spec.cwd, 'C:\\Users\\alice');
  assert.ok(spec.args.includes('BatchMode=no'));
});

test('the retained session lets OpenSSH prompt without requiring a password argument', () => {
  const args = terminalSessionArgs({ host: '192.168.1.4', user: 'alice', sshPort: 22 }, 12345, 'nonce');
  assert.ok(!args.includes('BatchMode=yes'));
  assert.ok(args.includes('BatchMode=no'));
  assert.ok(args.includes('ControlPath=none'));
});

test('authentication failures offer the terminal while network failures do not', () => {
  assert.ok(sshFailureNeedsInteractiveAuthentication('root@h: Permission denied (password,keyboard-interactive).'));
  assert.ok(sshFailureNeedsInteractiveAuthentication('Host key verification failed.'));
  assert.ok(!sshFailureNeedsInteractiveAuthentication('ssh: connect to host h port 22: Connection refused'));
});
