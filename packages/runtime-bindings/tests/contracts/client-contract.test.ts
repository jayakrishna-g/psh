import test from 'node:test';
import assert from 'node:assert/strict';

import {
  hostOnlyFeatureIds,
  missingRuntimeFeaturesForClient,
  runtimeFeatureContracts,
  runtimeFeatureIds,
  runtimeFeaturesForClient,
} from '../../src/core/client-contract.js';

test('runtime feature contract has no runtime parity gaps for desktop, cli, or vscode', () => {
  assert.ok(runtimeFeatureContracts.length > 0);
  assert.deepEqual(missingRuntimeFeaturesForClient('desktop'), []);
  assert.deepEqual(missingRuntimeFeaturesForClient('cli'), []);
  assert.deepEqual(missingRuntimeFeaturesForClient('vscode'), []);
  assert.deepEqual(runtimeFeaturesForClient('desktop'), runtimeFeatureIds());
  assert.deepEqual(runtimeFeaturesForClient('cli'), runtimeFeatureIds());
  assert.deepEqual(runtimeFeaturesForClient('vscode'), runtimeFeatureIds());
});

test('host-only desktop features stay out of runtime parity contract', () => {
  const runtimeIds = new Set(runtimeFeatureIds());
  for (const hostOnly of hostOnlyFeatureIds) {
    assert.equal(runtimeIds.has(hostOnly as never), false);
  }
});
