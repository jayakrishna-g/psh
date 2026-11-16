import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { RuntimeStatusMonitor } from '../../src/node-runtime/lifecycle/status-monitor.js';
import { waitForChildClose } from '../helpers/child-close.js';

const fixture = `
let sequence = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', () => {
  const mode = process.env.MONITOR_MODE;
  if (mode === 'hang') return;
  if (mode === 'malformed') return process.stdout.write('not JSON\\n');
  if (mode === 'oversized') return process.stdout.write('x'.repeat(1024 * 1024 + 1));
  const frame = JSON.stringify({ running: true, healthy: true, pid: process.pid, sequence: ++sequence }) + '\\n';
  process.stdout.write(frame.slice(0, 7));
  setTimeout(() => process.stdout.write(frame.slice(7)), 5);
}).on('close', () => process.exit(0));
process.stderr.write('ready\\n');
`;

function monitor(mode = 'normal', onSpawn?: (child: ChildProcessWithoutNullStreams) => void) {
  return new RuntimeStatusMonitor({
    command: process.execPath, argsPrefix: ['-e', fixture, '--'],
    env: { ...process.env, MONITOR_MODE: mode }, reload: false,
  }, [], { timeoutMs: 10_000, retryDelayMs: 20, idleMs: 30_000, onSpawn });
}

test('sequential polls reuse one process and concurrent readers share a fresh response', async (t) => {
  let spawns = 0;
  const watcher = monitor('normal', () => { spawns++; });
  t.after(() => watcher.close());
  const first = JSON.parse(await watcher.request());
  const pending = watcher.request();
  assert.equal(watcher.request(), pending);
  const second = JSON.parse(await pending);
  assert.equal(second.pid, first.pid);
  assert.equal(second.sequence, 2);
  assert.equal(JSON.parse(await watcher.request()).sequence, 3);
  assert.equal(spawns, 1);
});

for (const mode of ['hang', 'malformed', 'oversized']) {
  test(`a ${mode} monitor fails within a bound and backs off`, { timeout: 30_000 }, async (t) => {
    t.mock.timers.enable({ apis: mode === 'hang' ? ['Date', 'setTimeout'] : ['Date'], now: 1000 });
    let spawns = 0;
    let ready!: Promise<unknown>;
    const watcher = monitor(mode, (child) => {
      spawns++;
      ready = once(child.stderr, 'data');
    });
    t.after(() => watcher.close());
    const rejected = assert.rejects(watcher.request(), /status monitor/i);
    if (mode === 'hang') {
      await ready;
      t.mock.timers.tick(10_000);
    }
    await rejected;
    await assert.rejects(watcher.request(), /backoff/i);
    assert.equal(spawns, 1);
  });
}

test('monitor crash respawns on the next poll after backoff', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let child!: ChildProcessWithoutNullStreams;
  const watcher = monitor('normal', (value) => { child = value; });
  t.after(() => watcher.close());
  const initial = JSON.parse(await watcher.request());
  const closed = waitForChildClose(child);
  child.kill('SIGKILL');
  await closed;
  await assert.rejects(watcher.request(), /backoff/i);
  t.mock.timers.tick(21);
  const recovered = JSON.parse(await watcher.request());
  assert.notEqual(recovered.pid, initial.pid);
  assert.equal(recovered.sequence, 1);
});

test('closing rejects an in-flight request and retires only the monitor', async () => {
  let child!: ChildProcessWithoutNullStreams;
  const watcher = monitor('hang', (value) => { child = value; });
  const pending = watcher.request();
  const rejected = assert.rejects(pending, /closed/i);
  const closed = waitForChildClose(child);
  watcher.close();
  await rejected;
  await closed;
});

test('explicit close resets failure backoff for a fresh lifecycle', async (t) => {
  let spawns = 0;
  const watcher = new RuntimeStatusMonitor({
    command: process.execPath, argsPrefix: ['-e', fixture, '--'],
    env: { ...process.env, MONITOR_MODE: 'normal' }, reload: false,
  }, [], { retryDelayMs: 30_000, onSpawn: child => {
    if (++spawns === 1) child.kill('SIGKILL');
  } });
  t.after(() => watcher.close());
  await assert.rejects(watcher.request());
  watcher.close();
  assert.equal(JSON.parse(await watcher.request()).healthy, true);
  assert.equal(spawns, 2);
});

test('an idle monitor does not keep its client alive and exits on client pipe EOF', { timeout: 10_000 }, async () => {
  // A separate Node client must exit naturally despite holding a healthy monitor.
  const moduleUrl = new URL('../../src/node-runtime/lifecycle/status-monitor.ts', import.meta.url).href;
  const program = `
    import { RuntimeStatusMonitor } from ${JSON.stringify(moduleUrl)};
    const monitor = new RuntimeStatusMonitor({ command: process.execPath,
      argsPrefix: ['-e', ${JSON.stringify(fixture)}, '--'], env: process.env, reload: false }, []);
    console.log(JSON.parse(await monitor.request()).pid);
  `;
  const client = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  client.stdout.on('data', chunk => { output += chunk; });
  assert.equal((await once(client, 'close'))[0], 0);
  const pid = Number(output.trim());
  assert.ok(pid > 0);
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await delay(20);
  }
  assert.fail(`test-owned monitor ${pid} survived its client`);
});
