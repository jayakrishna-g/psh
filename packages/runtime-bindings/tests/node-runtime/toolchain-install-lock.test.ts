import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { withToolchainInstallLock } from '../../src/node-runtime/toolchain/install-lock.js';

test('Windows sharing violations during release do not strand a live installer lock', {
  skip: process.platform !== 'win32', timeout: 15_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtimeHome = join(root, 'runtime');
  const fixture = new URL('../helpers/install-lock-publication-worker.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(fixture), runtimeHome, 'sharing-retire'], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const messages: unknown[] = [];
  let stderr = '';
  child.on('message', message => messages.push(message));
  child.stderr?.on('data', data => { stderr += data; });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const [code] = await exited;
  assert.equal(code, 0, stderr);
  assert.deepEqual(messages, ['entered', 'completed', { sharingViolations: 3 }]);
  await assert.rejects(stat(join(root, '.runtime.toolchain-install.lock')), { code: 'ENOENT' });
  assert.equal(await withToolchainInstallLock(async () => 'reused', { runtimeHome, retries: 0 }), 'reused');
});

test('a freshly damaged owner record does not admit a second installer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { runtimeHome: join(root, 'runtime'), retries: 1, minDelayMs: 1, staleMs: 60_000 };
  let secondEntered = false;
  await withToolchainInstallLock(async () => {
    await writeFile(join(root, '.runtime.toolchain-install.lock/owner.json'), '{"pid":');
    await assert.rejects(withToolchainInstallLock(async () => { secondEntered = true; }, options), /lock is already held/);
    assert.equal(secondEntered, false);
  }, options);
});

for (const record of ['{"pid":', '{}', '{"pid":"123"}', '{"pid":0}', '{"pid":-1}', '{"pid":1.5}']) {
  test(`an aged invalid owner record cannot admit a competing installer: ${record}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const options = { runtimeHome: join(root, 'runtime'), retries: 1, minDelayMs: 1, staleMs: 60_000 };
    await withToolchainInstallLock(async () => {
      const lock = join(root, '.runtime.toolchain-install.lock');
      await writeFile(join(lock, 'owner.json'), record);
      const past = new Date(Date.now() - 120_000);
      await utimes(lock, past, past);
      await assert.rejects(withToolchainInstallLock(async () => assert.fail('second installer entered'), options), /lock is already held/);
    }, options);
  });
}

test('contending installers serialize their callbacks and release the lock', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { runtimeHome: join(root, 'runtime'), retries: 500, minDelayMs: 5, maxDelayMs: 10 };
  let active = 0;
  const results = await Promise.all(Array.from({ length: 6 }, (_, index) => withToolchainInstallLock(async () => {
    active += 1;
    assert.equal(active, 1);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    return index;
  }, options)));
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5]);
  assert.equal(await withToolchainInstallLock(async () => 'reused', options), 'reused');
});

test('a failed installation releases the lock and preserves its original error', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { runtimeHome: join(root, 'runtime'), retries: 0 };
  const failure = new Error('archive extraction failed');
  await assert.rejects(withToolchainInstallLock(async () => { throw failure; }, options), error => error === failure);
  assert.equal(await withToolchainInstallLock(async () => 'retry completed', options), 'retry completed');
});

test('an unreadable owner record cannot admit another installer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { runtimeHome: join(root, 'runtime'), retries: 1, minDelayMs: 1 };
  await withToolchainInstallLock(async () => {
    const owner = join(root, '.runtime.toolchain-install.lock/owner.json');
    await rm(owner);
    await mkdir(owner); // Portable read failure on Unix and Windows.
    await assert.rejects(withToolchainInstallLock(async () => assert.fail('second installer entered'), options), /lock is already held/);
  }, options);
  assert.equal(await withToolchainInstallLock(async () => 'retry completed', options), 'retry completed');
});

test('a live installer retains an aged lock; after process death installation can recover', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  const runtimeHome = join(root, 'runtime');
  const moduleUrl = new URL('../../src/node-runtime/toolchain/install-lock.ts', import.meta.url).href;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { withToolchainInstallLock } from ${JSON.stringify(moduleUrl)};
    await withToolchainInstallLock(async () => {
      process.send('locked');
      await new Promise(() => { setInterval(() => {}, 1000); });
    }, { runtimeHome: ${JSON.stringify(runtimeHome)} });
  `], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr?.on('data', data => { stderr += data; });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await rm(root, { recursive: true, force: true });
  });
  const ready = await Promise.race([
    once(child, 'message').then(([message]) => message),
    exited.then(() => { throw new Error(`installer exited before locking: ${stderr}`); }),
  ]);
  assert.equal(ready, 'locked');
  const past = new Date(Date.now() - 120_000);
  await utimes(join(root, '.runtime.toolchain-install.lock'), past, past);
  const options = { runtimeHome, staleMs: 60_000, retries: 2, minDelayMs: 1 };
  await assert.rejects(withToolchainInstallLock(async () => assert.fail('live owner was bypassed'), options), /lock is already held/);
  child.kill('SIGKILL');
  await exited;
  assert.equal(await withToolchainInstallLock(async () => 'recovered', options), 'recovered');
});

for (const aged of [false, true]) {
  test(`an acquisition without an owner record ${aged ? 'recovers after the grace period' : 'blocks during the grace period'}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const lock = join(root, '.runtime.toolchain-install.lock');
    await mkdir(lock);
    if (aged) {
      const past = new Date(Date.now() - 120_000);
      await utimes(lock, past, past);
    }
    const options = { runtimeHome: join(root, 'runtime'), staleMs: 60_000, retries: 2, minDelayMs: 1 };
    const install = withToolchainInstallLock(async () => 'installed', options);
    if (aged) assert.equal(await install, 'installed');
    else await assert.rejects(install, /lock is already held/);
  });
}

test('simultaneous recovery of a dead installer still admits only one writer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  for (let round = 0; round < 5; round += 1) {
    const runtimeHome = join(root, `runtime-${round}`);
    const lock = join(root, `.runtime-${round}.toolchain-install.lock`);
    await mkdir(lock);
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: exited.pid }));
    let active = 0;
    let peak = 0;
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => withToolchainInstallLock(async () => {
      active += 1;
      peak = Math.max(peak, active);
      try { await new Promise(resolve => setTimeout(resolve, 5)); }
      finally { active -= 1; }
    }, { runtimeHome, retries: 500, minDelayMs: 5, maxDelayMs: 10 })));
    assert.equal(peak, 1, `round ${round}: concurrent writers during recovery`);
    assert.deepEqual(results.map(result => result.status), Array(8).fill('fulfilled'),
      results.filter(result => result.status === 'rejected').map(result => String(result.reason)).join('\n'));
  }
});

test('independent processes recover one stale lock without overlapping installations', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  const runtimeHome = join(root, 'runtime');
  const lock = join(root, '.runtime.toolchain-install.lock');
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  await mkdir(lock);
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: exited.pid }));
  const moduleUrl = new URL('../../src/node-runtime/toolchain/install-lock.ts', import.meta.url).href;
  const children: ReturnType<typeof spawn>[] = [];
  const exits: Promise<unknown>[] = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.allSettled(exits);
    await rm(root, { recursive: true, force: true });
  });
  const results = await Promise.all(Array.from({ length: 6 }, async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { mkdir, rmdir } from 'node:fs/promises';
      import { withToolchainInstallLock } from ${JSON.stringify(moduleUrl)};
      process.send('ready');
      await new Promise(resolve => process.once('message', resolve));
      await withToolchainInstallLock(async () => {
        const writer = ${JSON.stringify(join(root, 'active-writer'))};
        await mkdir(writer); // A second writer fails even across process boundaries.
        try { await new Promise(resolve => setTimeout(resolve, 20)); }
        finally { await rmdir(writer); }
      }, { runtimeHome: ${JSON.stringify(runtimeHome)}, retries: 500, minDelayMs: 5, maxDelayMs: 10 });
      process.disconnect();
    `], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    children.push(child);
    let stderr = '';
    child.stderr?.on('data', data => { stderr += data; });
    const exit = once(child, 'exit');
    exits.push(exit);
    await Promise.race([
      once(child, 'message'),
      exit.then(() => { throw new Error(`installer exited before ready: ${stderr}`); }),
    ]);
    return { child, exit, diagnostics: () => stderr };
  }));
  for (const result of results) result.child.send('start');
  for (const result of results) {
    const [code] = await result.exit;
    assert.equal(code, 0, result.diagnostics());
  }
});

for (const recoveryOwnerAlive of [false, true]) {
  test(`a ${recoveryOwnerAlive ? 'live' : 'crashed'} recovery owner ${recoveryOwnerAlive ? 'blocks competing recovery' : 'can be recovered'}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const exited = spawnSync(process.execPath, ['-e', '']);
    assert.equal(exited.status, 0);
    const lock = join(root, '.runtime.toolchain-install.lock');
    await mkdir(lock);
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: exited.pid }));
    // Model the on-disk state left after recovery claims a dead installer.
    const info = await stat(lock, { bigint: true });
    const generation = createHash('sha256').update(`${info.dev}:${info.ino}:${info.birthtimeNs}`).digest('hex');
    const claim = join(lock, `.recovery-${generation}`);
    await mkdir(claim);
    await writeFile(join(claim, 'owner.json'), JSON.stringify({ pid: recoveryOwnerAlive ? process.pid : exited.pid }));
    const install = withToolchainInstallLock(async () => 'installed', {
      runtimeHome: join(root, 'runtime'), retries: 3, minDelayMs: 1,
    });
    if (recoveryOwnerAlive) await assert.rejects(install, /lock is already held/);
    else assert.equal(await install, 'installed');
  });
}

for (const failureMode of ['fail-write', 'fail-partial-write']) {
test(`${failureMode} preserves the error and allows immediate retry`, { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  const runtimeHome = join(root, 'runtime');
  const fixture = new URL('../helpers/install-lock-publication-worker.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(fixture), runtimeHome, failureMode], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr?.on('data', data => { stderr += data; });
  const messages: unknown[] = [];
  child.on('message', message => messages.push(message));
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await rm(root, { recursive: true, force: true });
  });
  const [code] = await exited;
  assert.equal(code, 0, stderr);
  assert.deepEqual(messages, [{ error: `injected ENOSPC ${failureMode === 'fail-write' ? 'before' : 'during'} owner publication`, code: 'ENOSPC' }]);
  assert.equal(await withToolchainInstallLock(async () => 'installed', { runtimeHome, retries: 0 }), 'installed');
});

}

test('a paused installer cannot overwrite an owner published in the meantime', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  const runtimeHome = join(root, 'runtime');
  const fixture = new URL('../helpers/install-lock-publication-worker.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(fixture), runtimeHome, 'pause-write'], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr?.on('data', data => { stderr += data; });
  const messages: unknown[] = [];
  child.on('message', message => messages.push(message));
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await rm(root, { recursive: true, force: true });
  });
  const [ready] = await Promise.race([
    once(child, 'message'),
    exited.then(() => { throw new Error(`installer exited before publication pause: ${stderr}`); }),
  ]);
  assert.equal(ready, 'publication-paused');
  const lock = join(root, '.runtime.toolchain-install.lock');
  await assert.rejects(stat(lock), { code: 'ENOENT' });
  await withToolchainInstallLock(async () => {
    const owner = await readFile(join(lock, 'owner.json'), 'utf8');
    child.send('resume');
    const [code] = await exited;
    assert.equal(code, 0, stderr);
    assert.equal(messages.includes('entered'), false, 'paused installer entered while replacement was active');
    assert.equal(await readFile(join(lock, 'owner.json'), 'utf8'), owner);
  }, { runtimeHome, staleMs: 60_000, retries: 2, minDelayMs: 1 });
  assert.equal(await withToolchainInstallLock(async () => 'retry', { runtimeHome }), 'retry');
});

for (const phase of ['acquisition', 'recovery'] as const) {
  test(`crash before ${phase} owner publication does not block a new installer`, { timeout: 15_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
    const runtimeHome = join(root, 'runtime');
    const lock = join(root, '.runtime.toolchain-install.lock');
    if (phase === 'recovery') {
      const dead = spawnSync(process.execPath, ['-e', '']);
      assert.equal(dead.status, 0);
      await mkdir(lock);
      await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: dead.pid }));
    }
    const fixture = new URL('../helpers/install-lock-publication-worker.mjs', import.meta.url);
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(fixture), runtimeHome,
      phase === 'recovery' ? 'pause-recovery' : 'pause-write'], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let stderr = '';
    child.stderr?.on('data', data => { stderr += data; });
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      await rm(root, { recursive: true, force: true });
    });
    const [ready] = await Promise.race([
      once(child, 'message'),
      exited.then(() => { throw new Error(`installer did not reach ${phase} pause: ${stderr}`); }),
    ]);
    assert.equal(ready, 'publication-paused');
    child.kill('SIGKILL');
    await exited;
    const options = { runtimeHome, staleMs: 60_000, retries: 3, minDelayMs: 1 };
    assert.equal(await withToolchainInstallLock(async () => 'installed', options), 'installed');
  });
}

test('a resumed publisher cannot enter while stale recovery has already authorized removal', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-lock-'));
  const runtimeHome = join(root, 'runtime');
  const fixture = new URL('../helpers/install-lock-publication-worker.mjs', import.meta.url);
  const children: ReturnType<typeof spawn>[] = [];
  const exits: Promise<unknown>[] = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.allSettled(exits);
    await rm(root, { recursive: true, force: true });
  });
  async function launch(mode: string, expected: string) {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(fixture), runtimeHome, mode], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    children.push(child);
    let stderr = '';
    const messages: unknown[] = [];
    child.stderr?.on('data', data => { stderr += data; });
    child.on('message', message => messages.push(message));
    const exited = once(child, 'exit');
    exits.push(exited);
    const [ready] = await Promise.race([
      once(child, 'message'),
      exited.then(() => { throw new Error(`${mode} exited before pause: ${stderr}`); }),
    ]);
    assert.equal(ready, expected);
    return { child, exited, messages };
  }
  const publisher = await launch('pause-write', 'publication-paused');
  const lock = join(root, '.runtime.toolchain-install.lock');
  // Model an interrupted acquisition from a previously shipped installer.
  await mkdir(lock, { recursive: true });
  const past = new Date(Date.now() - 600_000);
  await utimes(lock, past, past);
  const reaper = await launch('pause-remove', 'removal-paused');
  publisher.child.send('resume');
  await publisher.exited;
  const enteredDuringRemoval = publisher.messages.includes('entered');
  reaper.child.send('resume');
  await reaper.exited;
  assert.equal(enteredDuringRemoval, false, 'publisher entered after stale removal was authorized');
  assert.equal(await withToolchainInstallLock(async () => 'installed', { runtimeHome }), 'installed');
});
