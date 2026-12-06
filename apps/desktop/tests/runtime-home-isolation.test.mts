import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('runtime home tests preserve inherited installation and user data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-runtime-home-isolation-'));
  try {
    // Simulate a test command launched from an installed app. All inherited
    // paths are disposable fixtures, never the actual parent application paths.
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(CAIRNLY_|PYAPP|RUNTIME_)/.test(key)) delete env[key];
    }
    delete env.NODE_TEST_CONTEXT;
    const paths = {
      CAIRNLY_HOME: join(root, 'beta'),
      CAIRNLY_RUNTIME_HOME: join(root, 'beta', 'runtime'),
      CAIRNLY_DATA_DIR: join(root, 'beta', 'data'),
      CAIRNLY_LOG_DIR: join(root, 'beta', 'logs'),
    };
    for (const path of Object.values(paths)) {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, 'sentinel.txt'), 'must survive');
    }
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', '--test', 'tests/runtime-home.test.mts',
    ], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...env, ...paths, LOAD_INFRA_ENV: '0' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    for (const path of Object.values(paths)) {
      assert.equal(await readFile(join(path, 'sentinel.txt'), 'utf8'), 'must survive');
    }
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
