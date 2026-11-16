import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildRemoteHostId,
  buildRemoteHostRegistryKey,
  HostConnectionCoordinator,
  HostOperationSerializer,
  quietHostRetryDelayMs,
  SSH_HOST_QUIET_RETRY_DELAYS_MS,
  withHostConnectionBackoff,
} from '../src/main/ssh/host-connection.ts';

test('host identity ignores workspace paths but preserves SSH endpoint identity', () => {
  const host = {
    host: 'Build.EXAMPLE.test',
    user: 'Developer',
    port: 22,
    identityFile: '~/.ssh/build',
  };

  assert.equal(buildRemoteHostId(host), buildRemoteHostId({ ...host }));
  assert.notEqual(
    buildRemoteHostId(host),
    buildRemoteHostId({ ...host, user: 'another-user' }),
  );
  assert.notEqual(
    buildRemoteHostId(host),
    buildRemoteHostId({ ...host, identityFile: '~/.ssh/other' }),
  );
  assert.equal(
    buildRemoteHostId({ ...host, configAlias: 'BUILD-NODE' }),
    buildRemoteHostId({ ...host, host: '10.0.0.42', configAlias: 'build-node' }),
  );
});

test('explicit logins on one SSH alias never share host connection ownership', () => {
  const base = { host: 'build.test', user: 'alice', port: 22, configAlias: 'build-node' };
  assert.notEqual(buildRemoteHostId(base), buildRemoteHostId({ ...base, user: 'bob' }));
  assert.notEqual(buildRemoteHostId(base), buildRemoteHostId({ ...base, user: '' }),
    'an inherited config login is distinct from an explicit -l override');
});

test('SSH usernames retain case while DNS names and aliases remain case-insensitive', () => {
  const base = { host: 'build.test', user: 'Alice', port: 22 };
  assert.notEqual(buildRemoteHostId(base), buildRemoteHostId({ ...base, user: 'alice' }));
  assert.equal(buildRemoteHostId(base), buildRemoteHostId({ ...base, host: 'BUILD.TEST' }));
  assert.notEqual(buildRemoteHostId({ ...base, configAlias: 'node' }),
    buildRemoteHostId({ ...base, user: 'alice', configAlias: 'NODE' }));
});

test('host registry keys isolate authenticated desktop users', () => {
  const hostId = buildRemoteHostId({ host: 'build.test', user: 'dev', port: 22 });

  assert.equal(
    buildRemoteHostRegistryKey(hostId, 'user-a'),
    buildRemoteHostRegistryKey(hostId, 'user-a'),
  );
  assert.notEqual(
    buildRemoteHostRegistryKey(hostId, 'user-a'),
    buildRemoteHostRegistryKey(hostId, 'user-b'),
  );
});

test('coordinator shares one in-flight connection per host', async () => {
  const coordinator = new HostConnectionCoordinator<string>();
  let connectCalls = 0;
  let release!: (value: string) => void;
  const gate = new Promise<string>((resolve) => {
    release = resolve;
  });
  const connect = async () => {
    connectCalls += 1;
    return gate;
  };

  const first = coordinator.run('host-a', connect);
  const second = coordinator.run('host-a', connect);
  await Promise.resolve();
  assert.equal(connectCalls, 1);
  assert.equal(coordinator.isRunning('host-a'), true);
  assert.strictEqual(coordinator.current('host-a'), first);

  release('runtime-url');
  assert.deepEqual(await Promise.all([first, second]), ['runtime-url', 'runtime-url']);
  assert.equal(coordinator.isRunning('host-a'), false);
  assert.equal(coordinator.current('host-a'), null);

  await coordinator.run('host-a', async () => {
    connectCalls += 1;
    return 'reconnected';
  });
  assert.equal(connectCalls, 2, 'a completed host can be connected again later');
});

test('coordinator does not serialize independent hosts', async () => {
  const coordinator = new HostConnectionCoordinator<string>();
  const started: string[] = [];

  const results = await Promise.all([
    coordinator.run('host-a', async () => {
      started.push('host-a');
      return 'a';
    }),
    coordinator.run('host-b', async () => {
      started.push('host-b');
      return 'b';
    }),
  ]);

  assert.deepEqual(new Set(started), new Set(['host-a', 'host-b']));
  assert.deepEqual(results, ['a', 'b']);
});

test('host serializer queues same-host operations without sharing their results', async () => {
  const serializer = new HostOperationSerializer();
  const events: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const first = serializer.run('host-a', async () => {
    events.push('first:start');
    await firstGate;
    events.push('first:end');
    return 'old-auth-result';
  });
  const second = serializer.run('host-a', async () => {
    events.push('second:start');
    return 'new-auth-result';
  });
  const independent = serializer.run('host-b', async () => {
    events.push('other:start');
    return 'other-result';
  });

  await Promise.resolve();
  assert.deepEqual(events, ['first:start', 'other:start']);
  releaseFirst();
  assert.deepEqual(
    await Promise.all([first, second, independent]),
    ['old-auth-result', 'new-auth-result', 'other-result'],
  );
  assert.deepEqual(events, ['first:start', 'other:start', 'first:end', 'second:start']);
});

test('host connection retries three times with exponential backoff', async () => {
  const attempts: number[] = [];
  const delays: number[] = [];

  const result = await withHostConnectionBackoff(async (attempt) => {
    attempts.push(attempt);
    if (attempt < 3) throw new Error('host unavailable');
    return 'connected';
  }, {
    sleep: async (delayMs) => {
      delays.push(delayMs);
    },
  });

  assert.equal(result, 'connected');
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.deepEqual(delays, [1_000, 2_000]);
});

test('host connection reports the third failure without a fourth attempt', async () => {
  const attempts: number[] = [];

  await assert.rejects(
    withHostConnectionBackoff(async (attempt) => {
      attempts.push(attempt);
      throw new Error(`unavailable-${attempt}`);
    }, {
      sleep: async () => {},
    }),
    /unavailable-3/,
  );

  assert.deepEqual(attempts, [1, 2, 3]);
});

test('host connection stops immediately for a non-retryable failure', async () => {
  const attempts: number[] = [];
  const terminal = new Error('terminal runtime failure');

  await assert.rejects(
    withHostConnectionBackoff(async (attempt) => {
      attempts.push(attempt);
      throw terminal;
    }, {
      sleep: async () => assert.fail('terminal failure must not sleep'),
      shouldRetry: (error) => error !== terminal,
    }),
    /terminal runtime failure/,
  );

  assert.deepEqual(attempts, [1]);
});

test('quiet retries use the requested schedule, cap at five minutes, and apply bounded jitter', () => {
  const noJitter = SSH_HOST_QUIET_RETRY_DELAYS_MS.map((_, index) =>
    quietHostRetryDelayMs(index, () => 0.5));
  assert.deepEqual(noJitter, [...SSH_HOST_QUIET_RETRY_DELAYS_MS]);
  assert.equal(
    quietHostRetryDelayMs(999, () => 0.5),
    SSH_HOST_QUIET_RETRY_DELAYS_MS.at(-1),
  );
  assert.equal(quietHostRetryDelayMs(0, () => 0), 24_000);
  assert.equal(quietHostRetryDelayMs(0, () => 1), 36_000);
});
