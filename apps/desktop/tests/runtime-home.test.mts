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

// The app exports all four paths to child commands. Overriding only CAIRNLY_HOME
// leaves cleanup pointed at the installed Runtime and real user data.
const pathKeys = ['CAIRNLY_HOME', 'CAIRNLY_RUNTIME_HOME', 'CAIRNLY_DATA_DIR', 'CAIRNLY_LOG_DIR'] as const;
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
  assert.match(defaultRuntimeHome('prod'), /(?:^|[/\\])\.cairnly[/\\]runtime$/);
  assert.match(defaultRuntimeHome('beta'), /(?:^|[/\\])\.cairnly-beta[/\\]runtime$/);
  assert.match(defaultRuntimeHome('dev'), /(?:^|[/\\])\.cairnly-dev[/\\]runtime$/);
});

test('runtimeHomePaths resolves unified runtime and log roots', async () => {
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-desktop-runtime-home-'));
  try {
    process.env.CAIRNLY_HOME = cairnlyHome;
    resetRuntimeHomePathsForTests();

    const paths = runtimeHomePaths();

    assert.equal(paths.cairnlyHome, cairnlyHome);
    assert.equal(paths.home, join(cairnlyHome, 'runtime'));
    assert.equal(paths.dataDir, cairnlyHome);
    assert.equal(paths.logDir, join(cairnlyHome, 'logs'));
    assert.equal(paths.libDir, join(cairnlyHome, 'runtime', 'toolchain', 'lib'));
  } finally {
    resetRuntimeHomePathsForTests();
    await rm(cairnlyHome, { recursive: true, force: true });
  }
});

test('runtime launch environment is explicit and leaves parent and unrelated children unchanged', async () => {
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-desktop-env-'));
  try {
    process.env.CAIRNLY_HOME = cairnlyHome;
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
    assert.equal(first.CAIRNLY_HOME, cairnlyHome);
    assert.equal(first.CAIRNLY_DATA_DIR, cairnlyHome);
    assert.equal(first.CAIRNLY_RUNTIME_HOME, join(cairnlyHome, 'runtime'));
    assert.equal(first.CAIRNLY_LOG_DIR, join(cairnlyHome, 'logs'));
    assert.equal(first.KEEP, 'value');
    assert.deepEqual(second, first);
    // The managed toolchain lib/ aggregator must NOT be prepended: its pinned
    // binaries (notably the embedded dugite git) shadow the user's tools in
    // every child shell and break remote git operations.
    assert.equal(first.PATH, base.PATH);
    assert.equal(first.PATH?.includes(paths.libDir), false);

    const child = spawnSync(process.execPath, ['-e',
      'process.stdout.write(JSON.stringify([process.env.CAIRNLY_HOME, process.env.CAIRNLY_RUNTIME_HOME, process.env.CAIRNLY_DATA_DIR, process.env.CAIRNLY_LOG_DIR]))',
    ], { env: first, encoding: 'utf8', timeout: 10_000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), [cairnlyHome, paths.home, paths.dataDir, paths.logDir]);

    const terminalEnv = runtimeToolEnv(base);
    assert.equal(terminalEnv.PATH, base.PATH);
    for (const key of pathKeys) assert.equal(terminalEnv[key], undefined);
    first.CAIRNLY_HOME = 'changed-child';
    assert.equal(runtimeLaunchEnv(base).CAIRNLY_HOME, cairnlyHome);
  } finally {
    await rm(cairnlyHome, { recursive: true, force: true });
  }
});

test('wipeRuntimeHome and wipeRuntimeData remove resolved roots', async () => {
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-desktop-wipe-'));
  try {
    process.env.CAIRNLY_HOME = cairnlyHome;
    resetRuntimeHomePathsForTests();
    const paths = runtimeHomePaths();
    // Fail before any write or deletion if path resolution escapes this fixture.
    assert.equal(paths.home, join(cairnlyHome, 'runtime'));
    assert.equal(paths.dataDir, cairnlyHome);
    assert.equal(paths.logDir, join(cairnlyHome, 'logs'));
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
    await rm(cairnlyHome, { recursive: true, force: true });
  }
});
