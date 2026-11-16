import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compareReleaseVersions,
  fetchRuntimeReadyError,
  isCompatibleRuntime,
  RuntimeReadyError,
} from '../../src/runtime-api/runtime.js';

test('compareReleaseVersions orders dotted release strings', () => {
  assert.equal(compareReleaseVersions('0.2.0', '0.1.9'), 1);
  assert.equal(compareReleaseVersions('0.2.0', '0.2.0'), 0);
  assert.equal(compareReleaseVersions('0.1.9', '0.2.0'), -1);
  assert.equal(compareReleaseVersions('1.10.0', '1.2.99'), 1);
  assert.equal(compareReleaseVersions('26.515.0-beta.2', '26.515.0-beta.1'), 1);
  assert.equal(compareReleaseVersions('26.515.0-beta.1', '26.515.0b1'), 0);
  assert.equal(compareReleaseVersions('26.515.0', '26.515.0-beta.1'), 1);
  assert.equal(compareReleaseVersions('26.515.0-beta.1', '26.515.0'), -1);
  assert.equal(compareReleaseVersions('26.511.0', '26.501.1'), 1);
  assert.equal(compareReleaseVersions('26.526.0', '26.513.2'), 1);
});

test('isCompatibleRuntime requires matching version, api version, and features', () => {
  assert.equal(
    isCompatibleRuntime(
      {
        version: '0.2.0',
        variant: 'prod',
        api_version: 2,
        features: {
          composer_preferences: true,
          store_proxy: true,
          streaming_text_delta: true,
        },
      },
      { runtimeVersion: '0.2.0', apiVersion: 2, variant: 'prod' },
    ),
    true,
  );

  assert.equal(
    isCompatibleRuntime(
      {
        version: '0.1.0',
        variant: 'prod',
        api_version: 2,
        features: {
          composer_preferences: true,
          store_proxy: true,
          streaming_text_delta: true,
        },
      },
      { runtimeVersion: '0.2.0', apiVersion: 2, variant: 'prod' },
    ),
    false,
  );

  assert.equal(
    isCompatibleRuntime(
      {
        version: '26.515.0b1',
        variant: 'beta',
        api_version: 2,
        features: {
          composer_preferences: true,
          store_proxy: true,
          streaming_text_delta: true,
        },
      },
      { runtimeVersion: '26.515.0-beta.1', apiVersion: 2, variant: 'beta' },
    ),
    true,
  );

  assert.equal(
    isCompatibleRuntime(
      {
        version: '0.2.0',
        variant: 'dev',
        api_version: 2,
        features: {
          composer_preferences: true,
          store_proxy: true,
          streaming_text_delta: true,
        },
      },
      { runtimeVersion: '0.2.0', apiVersion: 2, variant: 'prod' },
    ),
    false,
  );
});

test('fetchRuntimeReadyError preserves structured readiness failures', async () => {
  const fetchImpl = (async () => new Response(
    JSON.stringify({
      code: 'migration_failed',
      message: 'Runtime data migration failed.',
      request_id: 'req_ready',
      details: { error: 'bad schema' },
    }),
    {
      status: 503,
      headers: { 'X-Request-ID': 'req_header' },
    },
  )) as typeof fetch;

  const error = await fetchRuntimeReadyError('http://127.0.0.1:6123', fetchImpl);

  assert(error instanceof RuntimeReadyError);
  assert.equal(error.status, 503);
  assert.equal(error.code, 'migration_failed');
  assert.equal(error.request_id, 'req_ready');
  assert.equal(error.message, 'Runtime data migration failed.');
  assert.deepEqual(error.details, { error: 'bad schema' });
});
