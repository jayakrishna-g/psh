const assert = require('node:assert/strict');
const test = require('node:test');

require('tsx/cjs');

const { ExperimentalFeaturesService } = require('../src/main/experimental-features/service.ts');
const {
  DEFAULT_EXPERIMENTAL_FEATURES,
  EXPERIMENTAL_FEATURE_IDS,
  normalizeExperimentalFeatures,
} = require('../src/shared/experimental-features.ts');

class MemoryStore {
  constructor(initial) {
    this.values = new Map();
    if (initial !== undefined) this.values.set('experimentalFeatures', initial);
  }

  get(key) {
    return this.values.get(key);
  }

  set(key, value) {
    this.values.set(key, value);
  }
}

test('registered experiments default off and preserve explicit stored choices', () => {
  assert.deepEqual([...EXPERIMENTAL_FEATURE_IDS], ['acp_harnesses', 'manager_thread']);
  assert.deepEqual(DEFAULT_EXPERIMENTAL_FEATURES, { acp_harnesses: false, manager_thread: false });
  assert.deepEqual(normalizeExperimentalFeatures(undefined), { acp_harnesses: false, manager_thread: false });
  assert.deepEqual(normalizeExperimentalFeatures({ acp_harnesses: true, unknown_feature: true }), { acp_harnesses: true, manager_thread: false });
});

test('graduated features (Spaces, hand-off, artifacts) are always on: a stored choice for them is dropped', () => {
  assert.deepEqual(
    normalizeExperimentalFeatures({ ssh_workspaces: false, handoff: false, artifacts: false, acp_harnesses: true }),
    { acp_harnesses: true, manager_thread: false },
  );
  const store = new MemoryStore({ ssh_workspaces: false, handoff: true });
  const service = new ExperimentalFeaturesService(store);
  assert.deepEqual(service.getSnapshot(), { acp_harnesses: false, manager_thread: false });
  assert.deepEqual(store.get('experimentalFeatures'), { acp_harnesses: false, manager_thread: false });
  assert.throws(() => service.setEnabled('ssh_workspaces', false), /Unknown experimental feature/);
});

test('experimental feature state persists through the allowlisted service', () => {
  const store = new MemoryStore({ acp_harnesses: false, unknown_feature: true });
  const service = new ExperimentalFeaturesService(store);

  assert.deepEqual(service.getSnapshot(), { acp_harnesses: false, manager_thread: false });
  assert.deepEqual(service.setEnabled('acp_harnesses', true), { acp_harnesses: true, manager_thread: false });

  const restored = new ExperimentalFeaturesService(store);
  assert.equal(restored.isEnabled('acp_harnesses'), true);
  assert.throws(
    () => restored.setEnabled('unknown_feature', true),
    /Unknown experimental feature/,
  );
});


test('Manager Thread is opt-in and persists independently of ACP harnesses', () => {
  const store = new MemoryStore();
  const service = new ExperimentalFeaturesService(store);
  assert.equal(service.isEnabled('manager_thread'), false);
  service.setEnabled('manager_thread', true);
  const restored = new ExperimentalFeaturesService(store);
  assert.equal(restored.isEnabled('manager_thread'), true);
  assert.equal(restored.isEnabled('acp_harnesses'), false);
});
