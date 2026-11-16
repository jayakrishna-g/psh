import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveWorkspaceRuntimeUrl } from '../src/renderer/src/lib/workspace-runtime-url.ts';

test('uses each workspace runtime instead of the active SSH runtime', () => {
  const runtimeUrl = resolveWorkspaceRuntimeUrl({
    workspaceId: 'local-two',
    appRuntimeUrl: 'http://127.0.0.1:56000',
    workspaceRuntimeUrls: {
      'local-one': 'http://127.0.0.1:56000',
      'local-two': 'http://127.0.0.1:56000',
      'remote-one': 'http://127.0.0.1:61000',
    },
  });

  assert.equal(runtimeUrl, 'http://127.0.0.1:56000');
});

test('uses the explicit SSH tunnel for a connected remote workspace', () => {
  const runtimeUrl = resolveWorkspaceRuntimeUrl({
    workspaceId: 'remote-one',
    appRuntimeUrl: 'http://127.0.0.1:56000',
    workspaceRuntimeUrls: {
      'local-one': 'http://127.0.0.1:56000',
      'remote-one': 'http://127.0.0.1:61000',
    },
  });

  assert.equal(runtimeUrl, 'http://127.0.0.1:61000');
});

test('does not route an unmapped background workspace to the active runtime', () => {
  const runtimeUrl = resolveWorkspaceRuntimeUrl({
    workspaceId: 'local-two',
    appRuntimeUrl: 'http://127.0.0.1:56000',
    workspaceRuntimeUrls: {},
  });

  assert.equal(runtimeUrl, null);
});

test('preserves an explicit disconnected workspace binding', () => {
  const runtimeUrl = resolveWorkspaceRuntimeUrl({
    workspaceId: 'remote-two',
    appRuntimeUrl: 'http://127.0.0.1:56000',
    workspaceRuntimeUrls: { 'remote-two': null },
  });

  assert.equal(runtimeUrl, null);
});

test('does not send an unmapped active SSH workspace to the app runtime', () => {
  const runtimeUrl = resolveWorkspaceRuntimeUrl({
    workspaceId: 'remote-one',
    appRuntimeUrl: 'http://127.0.0.1:56000',
    workspaceRuntimeUrls: {},
  });

  assert.equal(runtimeUrl, null);
});

test('uses the app runtime when no workspace is requested', () => {
  const runtimeUrl = resolveWorkspaceRuntimeUrl({
    workspaceId: null,
    appRuntimeUrl: 'http://127.0.0.1:56000',
    workspaceRuntimeUrls: {},
  });

  assert.equal(runtimeUrl, 'http://127.0.0.1:56000');
});
