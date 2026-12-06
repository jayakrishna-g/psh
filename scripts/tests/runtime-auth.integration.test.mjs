import assert from 'node:assert/strict';
import { delimiter, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runRuntimeSmoke } from './helpers/runtime-smoke.mjs';

const runtimeRoot = fileURLToPath(new URL('../../apps/runtime/', import.meta.url));

test('Runtime browser login, private APIs, and session survive daemon restart', {
  timeout: 300_000,
}, async () => {
  // The test stage prepares the source environment. A native artifact can also
  // be tested explicitly, after a build, without making packaging run tests.
  const binary = process.env.CAIRNLY_TEST_RUNTIME_BINARY;
  const result = await runRuntimeSmoke({
    command: binary ? resolve(binary) : resolve(runtimeRoot, '.venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    args: binary ? [] : ['-m', 'local_runtime'],
    env: {
      ...process.env,
      PYTHONPATH: binary ? '' : [runtimeRoot, resolve(runtimeRoot, '../../packages/cairnly-sdk')].join(delimiter),
    },
  });
  assert.ok(result.checks.includes('session-and-chat-restart'));
});
