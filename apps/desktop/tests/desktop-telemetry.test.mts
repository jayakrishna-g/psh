import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_POSTHOG_HOST,
  desktopTelemetryProperties,
  posthogClientConfig,
  safeZodVersion,
  schedulerMetricCapture,
} from '../src/renderer/src/lib/desktop-telemetry.ts';

test('analytics is off when no PostHog project token is built in', () => {
  assert.equal(posthogClientConfig(undefined), undefined);
  assert.equal(posthogClientConfig({}), undefined);
  assert.equal(posthogClientConfig({ VITE_POSTHOG_PROJECT_TOKEN: '  ', VITE_POSTHOG_HOST: 'https://eu.i.posthog.com' }), undefined);
});

test('a built-in token sends to PostHog Cloud US unless a host overrides it', () => {
  assert.equal(DEFAULT_POSTHOG_HOST, 'https://us.i.posthog.com');
  assert.deepEqual(posthogClientConfig({ VITE_POSTHOG_PROJECT_TOKEN: 'phc_test' }), {
    apiKey: 'phc_test',
    apiHost: 'https://us.i.posthog.com',
  });
  assert.deepEqual(
    posthogClientConfig({ VITE_POSTHOG_PROJECT_TOKEN: 'phc_test', VITE_POSTHOG_HOST: 'https://eu.i.posthog.com/' }),
    { apiKey: 'phc_test', apiHost: 'https://eu.i.posthog.com' },
  );
});

test('desktop telemetry properties include safe desktop version dimensions', () => {
  assert.deepEqual(
    desktopTelemetryProperties('26.703.0-beta.626060526'),
    {
      zod_version: '26.703.0-beta.626060526',
    },
  );
});

test('desktop telemetry accepts all repo-supported version formats', () => {
  assert.equal(safeZodVersion('26.703.0'), '26.703.0');
  assert.equal(safeZodVersion('26.703.0-beta.626060526'), '26.703.0-beta.626060526');
  assert.equal(safeZodVersion('26.703.0b626060526'), '26.703.0b626060526');
});

test('desktop telemetry drops missing, high-cardinality, and unsafe versions', () => {
  assert.equal(safeZodVersion(null), undefined);
  assert.equal(safeZodVersion('626060526'), undefined);
  assert.equal(safeZodVersion('26.703.0+626060526'), undefined);
  assert.equal(safeZodVersion('26.703.0-beta.626060526@example.com'), undefined);
  assert.deepEqual(desktopTelemetryProperties('626060526'), {});
});

test('a finished scheduler run becomes one snake_case PostHog event', () => {
  const failedRun = {
    kind: 'histogram',
    name: 'zod.scheduler.job.e2e_ms',
    value: 12.5,
    tags: { job_id: 'runtime.log_pruning', status: 'failed', error: 'secret path' },
    runtimeScope: 'remote' as const,
  };

  assert.deepEqual(schedulerMetricCapture(failedRun), {
    event: 'scheduler_job_run',
    properties: {
      job_id: 'runtime.log_pruning',
      status: 'failed',
      runtime_scope: 'remote',
      duration_ms: 12.5,
    },
  });

  // An unchanged skip has no duration: its counter is the run's one event.
  assert.deepEqual(
    schedulerMetricCapture({
      kind: 'counter',
      name: 'zod.scheduler.job',
      value: 1,
      tags: { job_id: 'memory.dream', status: 'unchanged' },
      runtimeScope: 'local',
    }),
    {
      event: 'scheduler_job_run',
      properties: { job_id: 'memory.dream', status: 'unchanged', runtime_scope: 'local' },
    },
  );
});

test('scheduler samples a duration already covers, or outside the allowlist, are not captured', () => {
  const counter = {
    kind: 'counter',
    name: 'zod.scheduler.job',
    value: 1,
    tags: { job_id: 'memory.dream', status: 'unchanged' },
    runtimeScope: 'local' as const,
  };
  const duration = {
    kind: 'histogram',
    name: 'zod.scheduler.job.e2e_ms',
    value: 3,
    tags: { job_id: 'memory.dream', status: 'succeeded' },
    runtimeScope: 'local' as const,
  };
  assert.ok(schedulerMetricCapture(counter));
  assert.ok(schedulerMetricCapture(duration));
  // started and outcome counters: the duration sample is the run's event.
  for (const status of ['started', 'succeeded', 'failed']) {
    assert.equal(schedulerMetricCapture({ ...counter, tags: { job_id: 'memory.dream', status } }), undefined);
  }
  assert.equal(schedulerMetricCapture({ ...duration, tags: { job_id: 'memory.dream', status: 'unchanged' } }), undefined);
  assert.equal(schedulerMetricCapture({ ...counter, name: 'zod.other' }), undefined);
  assert.equal(schedulerMetricCapture({ ...duration, kind: 'gauge' }), undefined);
  assert.equal(schedulerMetricCapture({ ...duration, value: Number.NaN }), undefined);
  assert.equal(schedulerMetricCapture({ ...duration, tags: { job_id: '/home/me/secrets', status: 'failed' } }), undefined);
  assert.equal(schedulerMetricCapture({ ...duration, tags: { status: 'failed' } }), undefined);
  // A status the runtime never sends, from a remote runtime, on either kind.
  for (const sample of [duration, counter]) {
    for (const status of ['', 'crashed', '<script>', 'succeeded ']) {
      assert.equal(schedulerMetricCapture({ ...sample, tags: { job_id: 'memory.dream', status } }), undefined);
    }
  }
});
