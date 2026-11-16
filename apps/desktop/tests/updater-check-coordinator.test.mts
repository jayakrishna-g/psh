import assert from 'node:assert/strict';
import test from 'node:test';

import {
  UpdateCheckCoordinator,
  type UpdateCheckAttempt,
} from '../src/main/updater/check-coordinator.ts';

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
} {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test('background failure reaches a silent terminal callback', async () => {
  const coordinator = new UpdateCheckCoordinator(1_000);
  const failures: Array<{ message: string; attempt: UpdateCheckAttempt }> = [];

  await assert.rejects(
    coordinator.run({
      userInitiated: false,
      execute: async () => {
        throw new Error('offline');
      },
      onFailure: (error, attempt) => {
        failures.push({ message: (error as Error).message, attempt });
      },
      onMissingTerminal: () => {
        assert.fail('a rejected check must not use the missing-terminal callback');
      },
    }),
    /offline/,
  );

  assert.deepEqual(failures, [{
    message: 'offline',
    attempt: { userInitiated: false },
  }]);
  assert.equal(coordinator.inProgress, false);
});

test('manual request joining a background check promotes the shared attempt', async () => {
  const coordinator = new UpdateCheckCoordinator(1_000);
  const check = deferred();
  const failures: UpdateCheckAttempt[] = [];
  let executions = 0;
  const options = {
    execute: () => {
      executions += 1;
      return check.promise;
    },
    onFailure: (_error: unknown, attempt: UpdateCheckAttempt) => {
      failures.push(attempt);
    },
    onMissingTerminal: () => {
      assert.fail('a rejected check must not use the missing-terminal callback');
    },
  };

  const background = coordinator.run({ ...options, userInitiated: false });
  const manual = coordinator.run({ ...options, userInitiated: true });
  check.reject(new Error('offline'));

  const results = await Promise.allSettled([background, manual]);

  assert.equal(executions, 1);
  assert.deepEqual(
    results.map((result) => result.status),
    ['rejected', 'rejected'],
  );
  assert.deepEqual(failures, [{ userInitiated: true }]);
});

test('a terminal event suppresses a duplicate failure callback', async () => {
  const coordinator = new UpdateCheckCoordinator(1_000);
  const check = deferred();
  const failures: UpdateCheckAttempt[] = [];

  const pending = coordinator.run({
    userInitiated: true,
    execute: () => check.promise,
    onFailure: (_error, attempt) => failures.push(attempt),
    onMissingTerminal: () => {
      assert.fail('a rejected check must not use the missing-terminal callback');
    },
  });

  await Promise.resolve();
  assert.deepEqual(coordinator.finishTerminal(), { userInitiated: true });
  check.reject(new Error('reported by electron-updater'));

  await assert.rejects(pending, /reported by electron-updater/);
  assert.deepEqual(failures, []);
  assert.equal(coordinator.inProgress, false);
});

test('timeout rejects the active check and reaches a terminal callback', async () => {
  const coordinator = new UpdateCheckCoordinator(5);
  const failures: string[] = [];

  await assert.rejects(
    coordinator.run({
      userInitiated: true,
      execute: () => new Promise<void>(() => undefined),
      onFailure: (error) => failures.push((error as Error).message),
      onMissingTerminal: () => {
        assert.fail('a timed-out check must use the failure callback');
      },
    }),
    /timed out/,
  );

  assert.deepEqual(failures, ['Update check timed out after 5ms']);
  assert.equal(coordinator.inProgress, false);
});

test('resolved check without an updater event returns to a terminal state', async () => {
  const coordinator = new UpdateCheckCoordinator(1_000);
  const missingTerminal: UpdateCheckAttempt[] = [];

  await coordinator.run({
    userInitiated: true,
    execute: async () => undefined,
    onFailure: () => {
      assert.fail('a resolved check must not use the failure callback');
    },
    onMissingTerminal: (attempt) => missingTerminal.push(attempt),
  });

  assert.deepEqual(missingTerminal, [{ userInitiated: true }]);
  assert.equal(coordinator.inProgress, false);
});
