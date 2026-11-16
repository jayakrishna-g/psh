import test from 'node:test';
import assert from 'node:assert/strict';

import { QuitCleanupCoordinator } from '../src/main/app/quit-cleanup.ts';

test('quit cleanup coalesces concurrent shutdown requests', async () => {
  let calls = 0;
  let release: (() => void) | null = null;
  const coordinator = new QuitCleanupCoordinator(
    async () => {
      calls += 1;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    () => assert.fail('cleanup should not fail'),
  );

  const first = coordinator.run();
  const second = coordinator.run();

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(coordinator.hasStarted(), true);
  assert.equal(coordinator.isComplete(), false);
  assert.equal(calls, 1);
  assert.equal(first, second);

  assert.ok(release);
  release();
  await first;
});

test('quit cleanup reports failures without leaving an unhandled rejection', async () => {
  const expected = new Error('shutdown failed');
  const errors: unknown[] = [];
  const coordinator = new QuitCleanupCoordinator(
    async () => {
      throw expected;
    },
    (error) => errors.push(error),
  );

  await coordinator.run();

  assert.deepEqual(errors, [expected]);
  assert.equal(coordinator.hasStarted(), true);
});

test('failed update reset permits a fresh cleanup before the next quit', async () => {
  let calls = 0;
  const coordinator = new QuitCleanupCoordinator(
    () => {
      calls += 1;
    },
    () => assert.fail('cleanup should not fail'),
  );

  await coordinator.run();
  coordinator.markComplete();
  assert.equal(coordinator.isComplete(), true);

  coordinator.reset();
  assert.equal(coordinator.hasStarted(), false);
  assert.equal(coordinator.isComplete(), false);

  await coordinator.run();
  assert.equal(calls, 2);
});
