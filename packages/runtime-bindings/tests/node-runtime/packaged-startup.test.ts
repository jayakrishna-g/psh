import assert from 'node:assert/strict';
import test from 'node:test';
import { warmPackagedRuntimeAssets } from '../../src/node-runtime/lifecycle/packaged-runtime.js';
import { RuntimeCommandTimeoutError } from '../../src/node-runtime/lifecycle/process-launcher.js';

test('a timed-out extraction does not authorize restoring the installed image', async () => {
  let restores = 0;
  await assert.rejects(warmPackagedRuntimeAssets({
    env: {},
    runVersionCommand: async () => ({ status: null, stdout: '', stderr: '', error: new RuntimeCommandTimeoutError(480_000) }),
    runRestoreCommand: async () => { restores++; return { status: 0, stdout: '', stderr: '' }; },
  }), /timed out/);
  assert.equal(restores, 0);
});
