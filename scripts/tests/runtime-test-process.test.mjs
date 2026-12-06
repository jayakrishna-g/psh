import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runTestProcess } from '../runtime-test-process.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-test-runner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { command: process.execPath, cwd: root, env: process.env,
    logPath: join(root, 'output.log'), timeoutMs: 10_000, output: false };
}

test('runner preserves failing exit status and both diagnostic streams', async t => {
  const options = await fixture(t);
  const result = await runTestProcess({ ...options, args: ['-e',
    'console.log("case started"); console.error("assertion failed"); process.exitCode = 7;'] });
  assert.equal(result.exitCode, 7);
  assert.equal(result.reason, 'exit');
  const log = await readFile(options.logPath, 'utf8');
  assert.match(log, /case started/);
  assert.match(log, /assertion failed/);
});

test('runner bounds a hung suite and stops its child process tree', { timeout: 20_000 }, async t => {
  const options = await fixture(t);
  const result = await runTestProcess({ ...options, timeoutMs: 2000, args: ['-e', `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)']);
    console.log('descendant=' + child.pid);
    setTimeout(() => {}, 6000);
  `] });
  assert.equal(result.exitCode, 124);
  assert.equal(result.reason, 'timeout');
  const log = await readFile(options.logPath, 'utf8');
  assert.match(log, /exceeded 2000 ms/);
  const pid = Number(log.match(/descendant=(\d+)/)?.[1]);
  assert.ok(pid > 0);
  // Windows may take a moment to retire a killed process handle.
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`Test descendant ${pid} survived the suite deadline`);
});

test('missing interpreter fails with diagnostic output', async t => {
  const options = await fixture(t);
  const result = await runTestProcess({ ...options, command: join(options.cwd, 'missing-python'), args: [] });
  assert.equal(result.exitCode, 1);
  assert.equal(result.reason, 'spawn-error');
  assert.match(await readFile(options.logPath, 'utf8'), /ENOENT/);
});

test('a cancelled run never launches the next suite', async t => {
  const options = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  const result = await runTestProcess({ ...options, signal: controller.signal,
    args: ['-e', 'console.log("SHOULD_NOT_LAUNCH")'] });
  assert.equal(result.exitCode, 130);
  assert.equal(result.reason, 'cancelled');
  assert.doesNotMatch(await readFile(options.logPath, 'utf8'), /SHOULD_NOT_LAUNCH/);
});

test('cancellation terminates the running suite and remains a failure', async t => {
  const options = await fixture(t);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300);
  try {
    const result = await runTestProcess({ ...options, signal: controller.signal,
      args: ['-e', 'setTimeout(() => {}, 6000)'] });
    assert.equal(result.exitCode, 130);
    assert.equal(result.reason, 'cancelled');
  } finally { clearTimeout(timer); }
});
