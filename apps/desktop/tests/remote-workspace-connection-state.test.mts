import assert from 'node:assert/strict';
import test from 'node:test';

import {
  resolveRemoteWorkspaceConnectionNoticeState,
  resolveRemoteWorkspaceConnectionStage,
  type RemoteWorkspaceHostState,
} from '../src/renderer/src/features/workspace/lib/remote-workspace-connection-state.ts';

const workspaceId = 'ssh_workspace';

function host(
  status: RemoteWorkspaceHostState['status'],
  overrides: Partial<RemoteWorkspaceHostState> = {},
): RemoteWorkspaceHostState {
  return {
    id: 'host-one',
    status,
    workspaces: [{ id: workspaceId }],
    ...overrides,
  };
}

test('selected idle and connecting remote workspaces show their setup transition', () => {
  assert.deepEqual(
    resolveRemoteWorkspaceConnectionNoticeState(workspaceId, [host('idle')], []),
    { kind: 'connecting', hostId: 'host-one', attempts: 0, reconnecting: false },
  );
  assert.deepEqual(
    resolveRemoteWorkspaceConnectionNoticeState(workspaceId, [host('connecting')], []),
    { kind: 'connecting', hostId: 'host-one', attempts: 0, reconnecting: false },
  );
});

test('connecting supersedes a stale disconnected marker during reconnect', () => {
  assert.deepEqual(
    resolveRemoteWorkspaceConnectionNoticeState(
      workspaceId,
      [host('connecting', { attempts: 2, generation: 3 })],
      [workspaceId],
    ),
    { kind: 'connecting', hostId: 'host-one', attempts: 2, reconnecting: true },
  );
});

test('unreachable and explicitly disconnected workspaces show the reconnect notice', () => {
  assert.deepEqual(
    resolveRemoteWorkspaceConnectionNoticeState(workspaceId, [host('unreachable')], []),
    { kind: 'disconnected', hostId: 'host-one' },
  );
  assert.deepEqual(
    resolveRemoteWorkspaceConnectionNoticeState(workspaceId, [host('idle')], [workspaceId]),
    { kind: 'disconnected', hostId: 'host-one' },
  );
});

test('runtime startup failures retain their safe structured failure for the composer', () => {
  const failure = {
    kind: 'runtime_startup' as const,
    code: 'migration_failed_terminal',
    phase: 'auth' as const,
    message: 'The remote runtime could not prepare its local data.',
    retryable: false,
    requestId: 'request-123',
  };
  assert.deepEqual(
    resolveRemoteWorkspaceConnectionNoticeState(
      workspaceId,
      [host('runtime_failed', { failure })],
      [],
    ),
    { kind: 'failed', hostId: 'host-one', failure },
  );
});

test('connected, local, and unrelated remote workspaces show no notice', () => {
  assert.equal(
    resolveRemoteWorkspaceConnectionNoticeState(workspaceId, [host('connected')], []),
    null,
  );
  assert.equal(
    resolveRemoteWorkspaceConnectionNoticeState(
      workspaceId,
      [host('connected')],
      [workspaceId],
    ),
    null,
  );
  assert.equal(resolveRemoteWorkspaceConnectionNoticeState('local_workspace', [], []), null);
  assert.equal(
    resolveRemoteWorkspaceConnectionNoticeState(
      workspaceId,
      [{ id: 'host-two', status: 'connecting', workspaces: [{ id: 'another_workspace' }] }],
      [],
    ),
    null,
  );
});

test('bootstrap phases map to restrained user-facing progress stages', () => {
  assert.deepEqual(resolveRemoteWorkspaceConnectionStage(undefined), {
    stage: 'contacting',
    step: 0,
  });
  assert.deepEqual(resolveRemoteWorkspaceConnectionStage('checking'), {
    stage: 'checking',
    step: 0,
  });
  assert.deepEqual(resolveRemoteWorkspaceConnectionStage('downloading_binary'), {
    stage: 'downloading',
    step: 1,
  });
  assert.deepEqual(resolveRemoteWorkspaceConnectionStage('transferring_binary'), {
    stage: 'copying',
    step: 1,
  });
  assert.deepEqual(resolveRemoteWorkspaceConnectionStage('warming_runtime'), {
    stage: 'installing',
    step: 1,
  });
  assert.deepEqual(resolveRemoteWorkspaceConnectionStage('authenticating'), {
    stage: 'authenticating',
    step: 2,
  });
  assert.deepEqual(resolveRemoteWorkspaceConnectionStage('starting'), {
    stage: 'starting',
    step: 3,
  });
  assert.deepEqual(resolveRemoteWorkspaceConnectionStage('ready'), {
    stage: 'opening',
    step: 3,
  });
});
