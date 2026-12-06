import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { terminalSessionArgs } from '../src/main/ssh/terminal-session.ts';

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function shellFixture(t: { after(fn: () => Promise<void>): void }) {
  const home = await mkdtemp(join(tmpdir(), 'cairnly-session-python-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  const bin = join(home, 'bin');
  await mkdir(bin);
  await symlink('/bin/sh', join(bin, 'sh'));
  const program = async (path: string, body: string) => {
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o700);
  };
  const run = (launcher?: string) => spawnSync('/bin/sh', ['-c', terminalSessionArgs(
    { host: 'example', user: 'alice' }, 12345, 'test-ready', launcher,
  ).at(-1)!], { env: { PATH: bin, HOME: home }, encoding: 'utf8', timeout: 3000 });
  const interpreter = (label: string) => `if [ "$1" = '-I' ] && [ "$2" = '-c' ]; then exit 0; fi\nprintf '%s\\n' '${label}'`;
  return { home, bin, run, program, interpreter };
}

test('session startup uses Python 3 even when its command is named python', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = await shellFixture(t);
  await fixture.program(join(fixture.bin, 'python'), fixture.interpreter('python-selected'));
  const result = fixture.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'python-selected');
});

test('session startup uses the cached runtime interpreter when system Python is missing', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = await shellFixture(t);
  const python = join(fixture.home, "cached ' python");
  await fixture.program(python, fixture.interpreter('managed-selected'));
  await fixture.program(join(fixture.home, 'runtime-launcher'), `printf '%s\\n' ${shellQuote(python)}`);
  const result = fixture.run('runtime-launcher');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'managed-selected');
});

test('an incompatible system Python does not prevent trying the managed interpreter', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = await shellFixture(t);
  await fixture.program(join(fixture.bin, 'python3'), 'exit 1');
  const python = join(fixture.home, 'managed-python');
  await fixture.program(python, fixture.interpreter('managed-selected'));
  await fixture.program(join(fixture.home, 'runtime-launcher'), `printf '%s\\n' ${shellQuote(python)}`);
  const result = fixture.run('runtime-launcher');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'managed-selected');
});

test('missing Python produces an actionable prerequisite error instead of an SSH auth failure', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = await shellFixture(t);
  const result = fixture.run();
  assert.equal(result.status, 78);
  assert.match(result.stderr, /CAIRNLY_SSH_PYTHON_UNAVAILABLE/);
  assert.match(result.stderr, /Python 3/);
  assert.doesNotMatch(result.stderr, /Permission denied|password/i);
});
