import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AppPowerSaveBlocker,
  RUNTIME_ACTIVITY_FAILURE_GRACE_MS,
  RuntimePowerPolicy,
  type PowerSaveBlockerApi,
} from '../src/main/app/power-save-blocker.ts';

function harness() {
  const starts: string[] = [];
  const stops: number[] = [];
  const active = new Set<number>();
  let nextId = 1;
  const api: PowerSaveBlockerApi = {
    start(type) {
      starts.push(type);
      const id = nextId++;
      active.add(id);
      return id;
    },
    stop(id) {
      stops.push(id);
      active.delete(id);
    },
    isStarted(id) {
      return active.has(id);
    },
  };
  return { blocker: new AppPowerSaveBlocker(api), starts, stops, active };
}

test('app power blocker prevents suspension once until shutdown', () => {
  const { blocker, starts, stops, active } = harness();

  assert.deepEqual(blocker.start(), { id: 1, started: true });
  assert.deepEqual(blocker.start(), { id: 1, started: false });
  assert.deepEqual(starts, ['prevent-app-suspension']);
  assert.deepEqual([...active], [1]);

  assert.equal(blocker.stop(), 1);
  assert.deepEqual(stops, [1]);
  assert.deepEqual([...active], []);
  assert.equal(blocker.stop(), null);
});

test('app power blocker can be reacquired after an interrupted quit', () => {
  const { blocker, starts, stops, active } = harness();

  assert.deepEqual(blocker.start(), { id: 1, started: true });
  assert.equal(blocker.stop(), 1);
  assert.deepEqual(blocker.start(), { id: 2, started: true });

  assert.deepEqual(starts, [
    'prevent-app-suspension',
    'prevent-app-suspension',
  ]);
  assert.deepEqual(stops, [1]);
  assert.deepEqual([...active], [2]);
});

test('app power blocker replaces a blocker stopped outside its lifecycle', () => {
  const { blocker, starts, active } = harness();

  assert.deepEqual(blocker.start(), { id: 1, started: true });
  active.delete(1);
  assert.deepEqual(blocker.start(), { id: 2, started: true });

  assert.equal(starts.length, 2);
  assert.deepEqual([...active], [2]);
});

test('runtime power policy releases an idle tray host but keeps open windows awake', () => {
  const { blocker, starts, stops, active } = harness();
  const policy = new RuntimePowerPolicy(blocker);

  policy.setWindowOpen(false);
  assert.equal(active.size, 0);

  policy.setWindowOpen(true);
  assert.deepEqual(starts, ['prevent-app-suspension']);
  assert.deepEqual([...active], [1]);

  policy.setRuntimeActive(true);
  policy.setWindowOpen(false);
  assert.deepEqual([...active], [1]);

  policy.setRuntimeActive(false);
  assert.deepEqual(stops, [1]);
  assert.equal(active.size, 0);
});

test('runtime power policy keeps a visible auxiliary window awake', () => {
  const { blocker, starts, stops, active } = harness();
  const policy = new RuntimePowerPolicy(blocker);

  policy.setAuxiliaryWindowOpen(true);
  assert.deepEqual(starts, ['prevent-app-suspension']);
  assert.deepEqual([...active], [1]);

  policy.setWindowOpen(true);
  policy.setAuxiliaryWindowOpen(false);
  assert.deepEqual([...active], [1]);

  policy.setWindowOpen(false);
  assert.deepEqual(stops, [1]);
  assert.equal(active.size, 0);
});

test('runtime power policy clears every lease on quit', () => {
  const { blocker, active } = harness();
  const policy = new RuntimePowerPolicy(blocker);
  policy.setRuntimeActive(true);
  assert.equal(active.size, 1);
  assert.equal(policy.stop(), 1);
  assert.equal(active.size, 0);
});

test('runtime power policy treats transient activity probe failures as unknown', () => {
  const { blocker, stops, active } = harness();
  const policy = new RuntimePowerPolicy(blocker);
  const confirmedAt = 1_000;

  policy.setRuntimeActivityObservation(true, confirmedAt);
  policy.setRuntimeActivityObservation(
    null,
    confirmedAt + RUNTIME_ACTIVITY_FAILURE_GRACE_MS - 1,
  );
  assert.equal(active.size, 1);
  assert.deepEqual(stops, []);

  policy.setRuntimeActivityObservation(
    null,
    confirmedAt + RUNTIME_ACTIVITY_FAILURE_GRACE_MS,
  );
  assert.equal(active.size, 0);
  assert.deepEqual(stops, [1]);
});
