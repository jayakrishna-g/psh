/**
 * Handing node-pty an executable it can actually find on Windows.
 *
 * node-pty resolves a relative command itself, and it does not do what Windows
 * does. `src/win/path_util.cc`:
 *
 *     for each dir in %Path%:
 *         PathCombineW(searchPath, dir, filename)   // the LITERAL filename
 *         if (file_exists(searchPath)) return searchPath
 *
 * No PATHEXT, no `.exe`. So `ssh` never matches `ssh.exe`, the search returns
 * an empty string, and `PtyStartProcess` throws `File not found: ` — with
 * nothing after the colon. The renderer turned that into "SSH exited with code
 * -1", which reads like a network failure; issue #232 is someone checking
 * their firewall and their VPN while OpenSSH had never been started at all.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPtySpawnSpec } from '../src/main/pty/pty-spawn.js';
import {
  bundledSshCandidates,
  resolveSshExecutable,
  sshExecutableCandidates,
} from '../src/main/pty/ssh-executable.js';

const WIN_ENV = {
  Path: 'C:\\Windows\\system32;C:\\Windows;C:\\Windows\\System32\\OpenSSH\\',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\alice',
};

/** node-pty's rule, reproduced: a directory entry matches only the exact name. */
function nodePtyWouldFind(command: string, files: string[]): boolean {
  if (!command.includes('\\') && !command.includes('/')) {
    return files.some((file) =>
      WIN_ENV.Path.split(';').some((dir) => `${dir.replace(/\\$/, '')}\\${command}` === file),
    );
  }
  return files.includes(command);
}

const INSTALLED = ['C:\\Windows\\System32\\OpenSSH\\ssh.exe'];

test('a bare `ssh` is exactly what node-pty cannot find on Windows', () => {
  // The regression this whole file exists for. If this ever starts passing,
  // node-pty grew PATHEXT support and the resolution below can be simplified.
  assert.equal(nodePtyWouldFind('ssh', INSTALLED), false);
  assert.equal(nodePtyWouldFind('ssh.exe', INSTALLED), true);
});

test('Windows gets an absolute path, which node-pty does not search at all', () => {
  const resolved = resolveSshExecutable(WIN_ENV, 'win32', (c) => INSTALLED.includes(c));

  assert.equal(resolved, 'C:\\Windows\\System32\\OpenSSH\\ssh.exe');
  assert.equal(nodePtyWouldFind(resolved, INSTALLED), true);
});

test('the last directory on Path is still reachable', () => {
  // node-pty splits %Path% on ';' in a loop that never pushes the segment
  // after the final separator, so whatever is last is never searched. Here
  // OpenSSH is last, which on a real machine it often is.
  const resolved = resolveSshExecutable(WIN_ENV, 'win32', (c) => INSTALLED.includes(c));

  assert.ok(resolved.startsWith('C:\\'), `expected an absolute path, got ${resolved}`);
});

test('the user’s own Path wins over the system copy', () => {
  // Someone who installed Git for Windows or a newer OpenSSH and put it ahead
  // of the system one meant that.
  const env = {
    ...WIN_ENV,
    Path: `C:\\Program Files\\Git\\usr\\bin;${WIN_ENV.Path}`,
  };
  const installed = ['C:\\Program Files\\Git\\usr\\bin\\ssh.exe', ...INSTALLED];

  assert.equal(
    resolveSshExecutable(env, 'win32', (c) => installed.includes(c)),
    'C:\\Program Files\\Git\\usr\\bin\\ssh.exe',
  );
});

test('OpenSSH is looked for where Windows ships it even when Path omits it', () => {
  // `C:\Windows\System32\OpenSSH` is a *subdirectory* of System32, so no
  // implicit system-directory search would reach it.
  const env = { Path: 'C:\\Windows\\system32;C:\\Windows', SystemRoot: 'C:\\Windows' };

  assert.equal(
    resolveSshExecutable(env, 'win32', (c) => INSTALLED.includes(c)),
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
  );
  assert.ok(sshExecutableCandidates(env, 'win32').some((c) => c.includes('Sysnative')));
});

test('with nothing found it still asks for the name Windows uses', () => {
  // A bare `ssh` could only fail the same silent way again.
  assert.equal(resolveSshExecutable(WIN_ENV, 'win32', () => false), 'ssh.exe');
});

test('POSIX is untouched — /usr/bin/ssh really is called ssh', () => {
  assert.equal(resolveSshExecutable({ HOME: '/Users/jay' }, 'darwin'), 'ssh');
  assert.deepEqual(sshExecutableCandidates({}, 'linux'), ['ssh']);
});

test('the spawn spec carries the resolved command through', () => {
  const spec = buildPtySpawnSpec(
    { type: 'ssh', host: '172.20.10.14', user: 'alice', sessionMode: 'authentication' },
    WIN_ENV,
    'win32',
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
  );

  assert.equal(spec.command, 'C:\\Windows\\System32\\OpenSSH\\ssh.exe');
  // The cwd fix from the previous round has to stay: a cwd of `/` killed the
  // PTY before this could even be reached.
  assert.equal(spec.cwd, 'C:\\Users\\alice');
});

/**
 * The machine with no OpenSSH at all.
 *
 * Windows has only shipped OpenSSH since 10 1803, it is an optional feature
 * that can be absent or removed, and Server images routinely lack it. Every
 * candidate above is then a miss, and the resolver used to hand node-pty
 * `ssh.exe` — a name that resolves to nothing, which is the same dead end
 * issue #232 started from.
 *
 * Cairnly already carries an OpenSSH for exactly this case, inside the pinned
 * `git` prereq (dugite-native is Git for Windows, which ships
 * `usr/bin/ssh.exe`). `git` is in DEFAULT_PREREQ_TOOLS, so it is installed
 * with uv, node and python on every machine.
 */

const BUNDLED = [
  'C:\\Users\\alice\\.cairnly\\runtime\\toolchain\\versions\\git\\2.53.0-3\\usr\\bin\\ssh.exe',
];

test('with no OpenSSH on the machine, the bundled git one is used', () => {
  const bare = { Path: 'C:\\Windows\\system32;C:\\Windows', SystemRoot: 'C:\\Windows' };

  const resolved = resolveSshExecutable(bare, 'win32', (c) => BUNDLED.includes(c), BUNDLED);

  assert.equal(resolved, BUNDLED[0]);
  assert.equal(nodePtyWouldFind(resolved, BUNDLED), true);
});

test('the bundled copy is a fallback, not a preference', () => {
  // Someone who installed a newer OpenSSH and put it on Path meant that. Ours
  // exists so the lookup cannot come up empty, not to override their choice.
  const installed = [...INSTALLED, ...BUNDLED];

  assert.equal(
    resolveSshExecutable(WIN_ENV, 'win32', (c) => installed.includes(c), BUNDLED),
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
  );
});

test('the bundled path stays in versions/, where its msys DLLs are', () => {
  // usr/bin/ssh.exe loads msys-2.0.dll and siblings from its own directory.
  // Linking it into the toolchain's lib/ aggregator — what every other managed
  // command does — would yield an ssh.exe that cannot start.
  const [candidate] = BUNDLED;

  assert.ok(candidate.includes('\\versions\\git\\'));
  assert.ok(!candidate.includes('\\lib\\'));
  assert.ok(candidate.endsWith('\\usr\\bin\\ssh.exe'));
});

test('a missing toolchain costs the bundled candidate, not the lookup', () => {
  const candidates = sshExecutableCandidates(WIN_ENV, 'win32', []);

  assert.ok(candidates.includes('C:\\Windows\\System32\\OpenSSH\\ssh.exe'));
  assert.equal(resolveSshExecutable(WIN_ENV, 'win32', () => false, []), 'ssh.exe');
});

test('non-Windows platforms get no bundled candidates', () => {
  assert.deepEqual(bundledSshCandidates('darwin', 'C:\\ignored'), []);
  assert.deepEqual(bundledSshCandidates('linux', 'C:\\ignored'), []);
});

test('newest git version wins when several are installed', () => {
  const versions = ['2.51.0-1', '2.53.0-3'];
  const mtimes: Record<string, number> = {
    'C:\\tc\\git\\2.51.0-1\\usr\\bin\\ssh.exe': 100,
    'C:\\tc\\git\\2.53.0-3\\usr\\bin\\ssh.exe': 900,
  };

  const candidates = bundledSshCandidates(
    'win32',
    'C:\\tc',
    () => versions,
    (candidate) => mtimes[candidate] ?? 0,
  );

  assert.equal(candidates[0], 'C:\\tc\\git\\2.53.0-3\\usr\\bin\\ssh.exe');
});
