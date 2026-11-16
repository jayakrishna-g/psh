import assert from 'node:assert/strict';
import test from 'node:test';

import {
  activateConnectedRemoteWorkspace,
  activateConnectedRemoteWorkspaces,
} from '../src/main/ssh/remote-workspace-activation.ts';

const pendingWorkspace = {
  id: 'ssh_111111111111',
  kind: 'ssh' as const,
  label: 'Remote repo',
  host: 'example.test',
  user: 'dev',
  port: 22,
  remoteRoot: '/srv/repo',
  workspaceRoot: '/srv/repo',
  workspaceKey: 'ssh://dev@example.test:22/%2Fsrv%2Frepo',
  createdAt: '2026-07-12T00:00:00.000Z',
  updatedAt: '2026-07-12T00:00:00.000Z',
};

const activatedWorkspace = {
  ...pendingWorkspace,
  id: 'ws_222222222222',
};
const environment = { platform: 'linux' as const, shell: '/bin/bash' };

test('promotes a connected SSH workspace to its runtime id without changing host connection ownership', async () => {
  const calls: string[] = [];
  const workspaceManager = {
    async activateRemoteWorkspace(
      config: typeof pendingWorkspace,
      runtimeUrl: string,
      options: { environment: typeof environment },
    ) {
      calls.push(`activate:${config.id}:${runtimeUrl}`);
      calls.push(`environment:${options.environment.platform}:${options.environment.shell}`);
      return { workspaceId: activatedWorkspace.id };
    },
    getRemoteWorkspaceById(workspaceId: string) {
      calls.push(`lookup:${workspaceId}`);
      return workspaceId === activatedWorkspace.id ? activatedWorkspace : null;
    },
  };
  const result = await activateConnectedRemoteWorkspace({
    workspaceManager,
    config: pendingWorkspace,
    runtimeUrl: 'http://127.0.0.1:43210',
    environment,
  });

  assert.equal(result.id, activatedWorkspace.id);
  assert.deepEqual(calls, [
    'activate:ssh_111111111111:http://127.0.0.1:43210',
    'environment:linux:/bin/bash',
    'lookup:ws_222222222222',
  ]);
});

test('surfaces runtime registration failures', async () => {
  const workspaceManager = {
    async activateRemoteWorkspace() {
      throw new Error('registration failed');
    },
    getRemoteWorkspaceById() {
      return null;
    },
  };
  await assert.rejects(
    activateConnectedRemoteWorkspace({
      workspaceManager,
      config: pendingWorkspace,
      runtimeUrl: 'http://127.0.0.1:43210',
      environment,
    }),
    /registration failed/,
  );
});

test('registers every host workspace before returning a publishable endpoint set', async () => {
  const secondPending = {
    ...pendingWorkspace,
    id: 'ssh_333333333333',
    remoteRoot: '/srv/other',
    workspaceRoot: '/srv/other',
  };
  const activated: string[] = [];
  const workspaceManager = {
    async activateRemoteWorkspace(config: typeof pendingWorkspace) {
      return { workspaceId: config.id.replace('ssh_', 'ws_') };
    },
    getRemoteWorkspaceById(workspaceId: string) {
      return {
        ...(workspaceId.endsWith('111111111111') ? pendingWorkspace : secondPending),
        id: workspaceId,
      };
    },
  };

  const result = await activateConnectedRemoteWorkspaces({
    workspaceManager,
    workspaces: [pendingWorkspace, secondPending],
    runtimeUrl: 'http://127.0.0.1:43210',
    environment,
    onActivated: (_configured, registered) => activated.push(registered.id),
  });

  assert.deepEqual(result.map((workspace) => workspace.id), [
    'ws_111111111111',
    'ws_333333333333',
  ]);
  assert.deepEqual(activated, result.map((workspace) => workspace.id));
});

test('registers same-host workspaces concurrently while preserving result order', async () => {
  const secondPending = {
    ...pendingWorkspace,
    id: 'ssh_333333333333',
    remoteRoot: '/srv/other',
    workspaceRoot: '/srv/other',
  };
  const started: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const workspaceManager = {
    async activateRemoteWorkspace(config: typeof pendingWorkspace) {
      started.push(config.id);
      if (config.id === pendingWorkspace.id) await firstGate;
      return { workspaceId: config.id.replace('ssh_', 'ws_') };
    },
    getRemoteWorkspaceById(workspaceId: string) {
      return {
        ...(workspaceId.endsWith('111111111111') ? pendingWorkspace : secondPending),
        id: workspaceId,
      };
    },
  };

  const activation = activateConnectedRemoteWorkspaces({
    workspaceManager,
    workspaces: [pendingWorkspace, secondPending],
    runtimeUrl: 'http://127.0.0.1:43210',
    environment,
  });

  await Promise.resolve();
  assert.deepEqual(started, [pendingWorkspace.id, secondPending.id]);
  releaseFirst();
  const result = await activation;
  assert.deepEqual(result.map((workspace) => workspace.id), [
    'ws_111111111111',
    'ws_333333333333',
  ]);
});

test('attempts all host workspaces but rejects publication when any registration fails', async () => {
  const secondPending = {
    ...pendingWorkspace,
    id: 'ssh_333333333333',
    remoteRoot: '/srv/other',
    workspaceRoot: '/srv/other',
  };
  const attempts: string[] = [];
  const failures: string[] = [];
  const workspaceManager = {
    async activateRemoteWorkspace(config: typeof pendingWorkspace) {
      attempts.push(config.id);
      if (config.id === secondPending.id) throw new Error('runtime rejected workspace');
      return { workspaceId: activatedWorkspace.id };
    },
    getRemoteWorkspaceById(workspaceId: string) {
      return workspaceId === activatedWorkspace.id ? activatedWorkspace : null;
    },
  };

  await assert.rejects(
    activateConnectedRemoteWorkspaces({
      workspaceManager,
      workspaces: [pendingWorkspace, secondPending],
      runtimeUrl: 'http://127.0.0.1:43210',
      environment,
      onFailed: ({ workspace }) => failures.push(workspace.id),
    }),
    /Failed to register 1 remote workspace.*runtime rejected workspace/,
  );
  assert.deepEqual(attempts, [pendingWorkspace.id, secondPending.id]);
  assert.deepEqual(failures, [secondPending.id]);
});
