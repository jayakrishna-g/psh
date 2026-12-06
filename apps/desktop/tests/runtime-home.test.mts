import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import {
  defaultRuntimeHome,
  runtimeLaunchEnv,
  runtimeToolEnv,
  resetRuntimeHomePathsForTests,
  runtimeHomePaths,
  wipeRuntimeData,
  wipeRuntimeHome,
} from '../src/main/runtime/runtime-paths.ts';

// The app exports all four paths to child commands. Overriding only PSH_HOME
// leaves cleanup pointed at the installed Runtime and real user data.
const pathKeys = ['PSH_HOME', 'PSH_RUNTIME_HOME', 'PSH_DATA_DIR', 'PSH_LOG_DIR'] as const;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of [...pathKeys, 'PATH']) savedEnv.set(key, process.env[key]);
  for (const key of pathKeys) delete process.env[key];
  resetRuntimeHomePathsForTests();
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  resetRuntimeHomePathsForTests();
});

test('desktop runtime home defaults are variant-scoped', () => {
  assert.match(defaultRuntimeHome('prod'), /(?:^|[/\\])\.psh[/\\]runtime$/);
  assert.match(defaultRuntimeHome('beta'), /(?:^|[/\\])\.psh-beta[/\\]runtime$/);
  assert.match(defaultRuntimeHome('dev'), /(?:^|[/\\])\.psh-dev[/\\]runtime$/);
});

test('runtimeHomePaths resolves unified runtime and log roots', async () => {
  const pshHome = await mkdtemp(join(tmpdir(), 'psh-desktop-runtime-home-'));
  try {
    process.env.PSH_HOME = pshHome;
    resetRuntimeHomePathsForTests();

    const paths = runtimeHomePaths();

    assert.equal(paths.pshHome, pshHome);
    assert.equal(paths.home, join(pshHome, 'runtime'));
    assert.equal(paths.dataDir, pshHome);
    assert.equal(paths.logDir, join(pshHome, 'logs'));
    assert.equal(paths.libDir, join(pshHome, 'runtime', 'toolchain', 'lib'));
  } finally {
    resetRuntimeHomePathsForTests();
    await rm(pshHome, { recursive: true, force: true });
  }
});

test('runtime launch environment is explicit and leaves parent and unrelated children unchanged', async () => {
  const pshHome = await mkdtemp(join(tmpdir(), 'psh-desktop-env-'));
  try {
    process.env.PSH_HOME = pshHome;
    resetRuntimeHomePathsForTests();
    const parentBefore = { ...process.env };
    const base = Object.freeze({ PATH: ['/usr/bin', '/bin'].join(delimiter), KEEP: 'value' });
    const first = runtimeLaunchEnv(base);
    const second = runtimeLaunchEnv(first);
    const paths = runtimeHomePaths();

    assert.equal(Object.keys(process.env).length, Object.keys(parentBefore).length);
    assert.equal(Object.entries(parentBefore).every(([key, value]) => process.env[key] === value), true,
      'Building a child environment must not mutate the parent');
    assert.deepEqual(base, { PATH: ['/usr/bin', '/bin'].join(delimiter), KEEP: 'value' });
    assert.equal(first.PSH_HOME, pshHome);
    assert.equal(first.PSH_DATA_DIR, pshHome);
    assert.equal(first.PSH_RUNTIME_HOME, join(pshHome, 'runtime'));
    assert.equal(first.PSH_LOG_DIR, join(pshHome, 'logs'));
    assert.equal(first.KEEP, 'value');
    assert.deepEqual(second, first);
    // The managed toolchain lib/ aggregator must NOT be prepended: its pinned
    // binaries (notably the embedded dugite git) shadow the user's tools in
    // every child shell and break remote git operations.
    assert.equal(first.PATH, base.PATH);
    assert.equal(first.PATH?.includes(paths.libDir), false);

    const child = spawnSync(process.execPath, ['-e',
      'process.stdout.write(JSON.stringify([process.env.PSH_HOME, process.env.PSH_RUNTIME_HOME, process.env.PSH_DATA_DIR, process.env.PSH_LOG_DIR]))',
    ], { env: first, encoding: 'utf8', timeout: 10_000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), [pshHome, paths.home, paths.dataDir, paths.logDir]);

    const terminalEnv = runtimeToolEnv(base);
    assert.equal(terminalEnv.PATH, base.PATH);
    for (const key of pathKeys) assert.equal(terminalEnv[key], undefined);
    first.PSH_HOME = 'changed-child';
    assert.equal(runtimeLaunchEnv(base).PSH_HOME, pshHome);
  } finally {
    await rm(pshHome, { recursive: true, force: true });
  }
});

test('wipeRuntimeHome and wipeRuntimeData remove resolved roots', async () => {
  const pshHome = await mkdtemp(join(tmpdir(), 'psh-desktop-wipe-'));
  try {
    process.env.PSH_HOME = pshHome;
    resetRuntimeHomePathsForTests();
    const paths = runtimeHomePaths();
    // Fail before any write or deletion if path resolution escapes this fixture.
    assert.equal(paths.home, join(pshHome, 'runtime'));
    assert.equal(paths.dataDir, pshHome);
    assert.equal(paths.logDir, join(pshHome, 'logs'));
    mkdirSync(paths.home, { recursive: true });
    writeFileSync(join(paths.home, 'marker.txt'), 'runtime');
    writeFileSync(join(paths.dataDir, 'data-marker.txt'), 'data');

    await wipeRuntimeHome();
    assert.equal(existsSync(paths.home), false);
    assert.equal(existsSync(paths.dataDir), true);

    await wipeRuntimeData();
    assert.equal(existsSync(paths.dataDir), false);
  } finally {
    resetRuntimeHomePathsForTests();
    await rm(pshHome, { recursive: true, force: true });
  }
});
