import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { runRuntimeCommandAsync } from '../../src/node-runtime/lifecycle/process-launcher.js';

const realSetTimeout = globalThis.setTimeout;
const waitForProcess = () => new Promise<void>(resolve => realSetTimeout(resolve, 20));

for (const launcherExits of [false, true]) {
  test(`command timeout settles despite inherited pipes (launcher exits=${launcherExits})`, { timeout: 30_000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-command-timeout-'));
    const pidFile = join(root, 'owned-pids.json');
    let pids: number[] = [];
    t.after(() => {
      try { pids = JSON.parse(readFileSync(pidFile, 'utf8')); } catch { /* spawn may have failed */ }
      for (const pid of pids) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ }
      }
      rmSync(root, { recursive: true, force: true });
    });
    const grandchild = `process.on('SIGTERM', () => {}); process.send('ready'); process.disconnect(); setInterval(() => {}, 1_000);`;
    const launcher = `
      const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 1, 2, 'ipc'] });
      process.on('SIGTERM', () => {});
      child.once('message', () => {
        require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]));
        ${launcherExits ? 'process.exit(0);' : 'setInterval(() => {}, 1_000);'}
      });
    `;
    const spec = { command: process.execPath, argsPrefix: [], env: process.env, reload: false };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = runRuntimeCommandAsync(spec, ['-e', launcher], { timeoutMs: 10_000 });
    // The timeout exercises a running process tree, regardless of how long
    // the host needs to start Node and publish the test-owned PIDs.
    while (!pids.length) {
      try { pids = JSON.parse(readFileSync(pidFile, 'utf8')); } catch { /* not ready yet */ }
      if (!pids.length) await waitForProcess();
    }
    assert.equal(pids.length, 2);
    assert.ok(pids.every(pid => pid > 0));
    t.mock.timers.tick(10_000);
    t.mock.timers.tick(500);
    const result = await pending;
    t.mock.timers.reset();
    if (process.platform === 'win32' && launcherExits && result.status === 0) {
      // Windows may close the inherited pipe handles with the launcher. An
      // already-complete command is also a valid bounded outcome.
      assert.equal(result.error, undefined);
    } else {
      assert.equal(result.status, null);
      assert.match(result.error?.message ?? '', /timed out/);
    }
    pids = JSON.parse(readFileSync(pidFile, 'utf8'));
    // POSIX process groups allow cleanup even after the launcher has exited.
    // Windows needs a live launcher for taskkill /T; settlement is still bounded.
    if (process.platform !== 'win32' || !launcherExits) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const alive = pids.some(pid => {
          try { process.kill(pid, 0); return true; } catch { return false; }
        });
        if (!alive) break;
        await delay(20);
      }
      for (const pid of pids) assert.throws(() => process.kill(pid, 0));
    }
    // A subsequent queued operation can complete normally after the timeout.
    const next = await runRuntimeCommandAsync(spec, ['-e', 'console.log("next command")'], { timeoutMs: 2_000 });
    assert.equal(next.status, 0);
    assert.equal(next.stdout.trim(), 'next command');
  });
}
