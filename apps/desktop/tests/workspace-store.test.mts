import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildRemoteWorkspaceKey,
  deleteLocalWorkspaceRecord,
  EXPLORATION_WORKSPACE_LABEL_PREFIX_BY_CATEGORY,
  nextExplorationWorkspaceLabel,
  renameLocalWorkspaceRecord,
  type DesktopStoreSchema,
  type StoredLocalWorkspace,
  type StoredWorkspace,
} from '../src/main/config/store.ts';
import { supersedePendingWorkspaceOpen } from '../src/main/workspaces/workspace-open-state.ts';
import * as workspaceStore from '../src/main/config/store.ts';

function localWorkspace(overrides: Partial<StoredLocalWorkspace> & { id: string; workspaceRoot: string; workspaceKey: string }): StoredLocalWorkspace {
  return {
    kind: 'local',
    label: overrides.id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function remoteWorkspace(overrides: Partial<StoredWorkspace> & { id: string; workspaceRoot: string; workspaceKey: string }): StoredWorkspace {
  return {
    kind: 'ssh',
    label: overrides.id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    host: 'devbox',
    user: 'codex',
    port: 22,
    remoteRoot: overrides.workspaceRoot,
    ...overrides,
  };
}

function createStore(initial: Partial<DesktopStoreSchema>) {
  const values: DesktopStoreSchema = {
    windowBounds: undefined,
    recentFolders: [],
    currentFolder: null,
    pendingOpenWorkspacePath: null,
    lastActiveWorkspaceId: null,
    authenticatedUserId: null,
    clientProfileId: 'profile',
    onboarding: null,
    onboardingCompletedVersion: null,
    onboardingInstallFingerprint: null,
    onboardingInstallReplacementExpectedAt: null,
    pendingAppLifecycleNotification: null,
    chatIds: {},
    workspaces: [],
    remoteWorkspaces: [],
    ...initial,
  };

  return {
    get<K extends keyof DesktopStoreSchema>(key: K): DesktopStoreSchema[K] {
      return values[key];
    },
    set<K extends keyof DesktopStoreSchema>(key: K, value: DesktopStoreSchema[K]): void {
      values[key] = value;
    },
    values,
  };
}

test('old Pet chats become projectless at startup without renaming or moving their stored workspace', () => {
  const pet = localWorkspace({ id: 'ws_111111111111', workspaceRoot: '/runtime/ghost-workspace', workspaceKey: 'local://pet', label: 'Pet' });
  const project = localWorkspace({ id: 'ws_222222222222', workspaceRoot: '/projects/ghost-workspace', workspaceKey: 'local://project', label: 'Pet' });
  const remote = remoteWorkspace({ id: 'ssh_333333333333', workspaceRoot: '/runtime/ghost-workspace', workspaceKey: 'ssh://pet' });
  const store = createStore({ workspaces: [pet, project, remote], lastActiveWorkspaceId: project.id });
  assert.equal(typeof workspaceStore.markProjectlessWorkspaceRecord, 'function');
  workspaceStore.markProjectlessWorkspaceRecord(store, '/runtime/ghost-workspace');
  assert.deepEqual(store.values.workspaces, [{ ...pet, isProjectless: true }, project, remote]);
  assert.equal(store.values.lastActiveWorkspaceId, project.id);
  const migrated = store.values.workspaces;
  workspaceStore.markProjectlessWorkspaceRecord(store, '/runtime/ghost-workspace/');
  assert.equal(store.values.workspaces, migrated, 'idempotent registration does not rewrite preferences');
});

test('an explicit workspace choice supersedes a pending external workspace open', () => {
  const store = createStore({ pendingOpenWorkspacePath: '/pending/workspace' });

  supersedePendingWorkspaceOpen(store as never);

  assert.equal(store.values.pendingOpenWorkspacePath, null);
});

test('remote workspace identity includes SSH aliases and explicit identity files', () => {
  const base = {
    host: 'devbox.internal',
    user: 'root',
    port: 22,
    remoteRoot: '/workspace/project',
  };

  assert.notEqual(
    buildRemoteWorkspaceKey({ ...base, configAlias: 'team-devbox-1' }),
    buildRemoteWorkspaceKey({ ...base, configAlias: 'team-devbox-2' }),
  );
  assert.notEqual(
    buildRemoteWorkspaceKey({ ...base, identityFile: '~/.ssh/key-a' }),
    buildRemoteWorkspaceKey({ ...base, identityFile: '~/.ssh/key-b' }),
  );
  assert.equal(
    buildRemoteWorkspaceKey({ ...base, configAlias: 'TEAM-DEVBOX-1' }),
    buildRemoteWorkspaceKey({ ...base, configAlias: 'team-devbox-1' }),
  );
});

test('remote folder identity cannot merge different logins through one SSH alias', () => {
  const base = { host: 'build.test', user: 'Alice', port: 22, remoteRoot: '/srv/repo', configAlias: 'build' };
  assert.notEqual(buildRemoteWorkspaceKey(base), buildRemoteWorkspaceKey({ ...base, user: 'bob' }));
  assert.notEqual(buildRemoteWorkspaceKey(base), buildRemoteWorkspaceKey({ ...base, user: 'alice' }));
  assert.notEqual(buildRemoteWorkspaceKey(base), buildRemoteWorkspaceKey({ ...base, user: '' }));
});

test('remote folder identity preserves case-sensitive direct-host usernames', () => {
  const base = { host: 'build.test', user: 'Alice', port: 22, remoteRoot: '/srv/repo' };
  assert.notEqual(buildRemoteWorkspaceKey(base), buildRemoteWorkspaceKey({ ...base, user: 'alice' }));
});

test('renameLocalWorkspaceRecord updates the local label and timestamp', () => {
  const workspace = localWorkspace({
    id: 'ws_111111111111',
    workspaceRoot: '/repo/a',
    workspaceKey: 'local://a',
  });
  const store = createStore({ workspaces: [workspace] });

  const renamed = renameLocalWorkspaceRecord(
    store,
    workspace.id,
    '  Project Alpha  ',
    '2026-02-01T00:00:00.000Z',
  );

  assert.equal(renamed.label, 'Project Alpha');
  assert.equal(renamed.updatedAt, '2026-02-01T00:00:00.000Z');
  assert.equal(store.values.workspaces[0]?.label, 'Project Alpha');
});

test('legacy local records remain compatible and worktree metadata survives rename', () => {
  const legacy = localWorkspace({
    id: 'ws_111111111111',
    workspaceRoot: '/repo/legacy',
    workspaceKey: 'local://legacy',
  });
  const worktree = localWorkspace({
    id: 'ws_222222222222',
    workspaceRoot: '/managed/topic',
    workspaceKey: 'local://managed-topic',
    worktree: {
      sourceWorkspaceId: legacy.id,
      sourceWorkspaceRoot: legacy.workspaceRoot,
      gitCommonDir: '/repo/legacy/.git',
      branch: 'feature/topic',
      baseRef: '0123456789abcdef',
      path: '/managed/topic',
    },
  });
  const store = createStore({ workspaces: [legacy, worktree] });

  renameLocalWorkspaceRecord(store, worktree.id, 'Topic workspace');

  const [storedLegacy, storedWorktree] = store.values.workspaces;
  if (storedLegacy?.kind !== 'local' || storedWorktree?.kind !== 'local' || worktree.kind !== 'local') {
    assert.fail('expected local workspace records');
  }
  assert.equal(storedLegacy.worktree, undefined);
  assert.deepEqual(storedWorktree.worktree, worktree.worktree);
});

test('deleteLocalWorkspaceRecord removes the record and clears dependent store pointers', () => {
  const target = localWorkspace({
    id: 'ws_111111111111',
    workspaceRoot: '/repo/a',
    workspaceKey: 'local://a',
  });
  const other = localWorkspace({
    id: 'ws_222222222222',
    workspaceRoot: '/repo/b',
    workspaceKey: 'local://b',
  });
  const remote = remoteWorkspace({
    id: 'ws_333333333333',
    workspaceRoot: '/remote/c',
    workspaceKey: 'ssh://c',
  });
  const store = createStore({
    currentFolder: target.workspaceRoot,
    lastActiveWorkspaceId: target.id,
    chatIds: {
      [target.workspaceKey]: 'chat-a',
      [other.workspaceKey]: 'chat-b',
    },
    workspaces: [target, other, remote],
  });

  const deleted = deleteLocalWorkspaceRecord(store, target.id);

  assert.equal(deleted.id, target.id);
  assert.deepEqual(store.values.workspaces.map((workspace) => workspace.id), [other.id, remote.id]);
  assert.equal(store.values.lastActiveWorkspaceId, null);
  assert.equal(store.values.currentFolder, null);
  assert.deepEqual(store.values.chatIds, { [other.workspaceKey]: 'chat-b' });
});

test('nextExplorationWorkspaceLabel uses deterministic category names', () => {
  assert.equal(
    nextExplorationWorkspaceLabel([], 'presentation'),
    'Presentation 1',
  );
  assert.equal(
    nextExplorationWorkspaceLabel([], 'academic-research'),
    'Research 1',
  );
  assert.equal(
    nextExplorationWorkspaceLabel([], 'writing'),
    'Writing 1',
  );
});

test('nextExplorationWorkspaceLabel increments the selected category number', () => {
  const labels = [
    localWorkspace({
      id: 'ws_111111111111',
      label: 'Presentation 1',
      workspaceRoot: '/repo/a',
      workspaceKey: 'local://a',
    }),
    localWorkspace({
      id: 'ws_222222222222',
      label: 'Presentation 2',
      workspaceRoot: '/repo/b',
      workspaceKey: 'local://b',
    }),
    localWorkspace({
      id: 'ws_333333333333',
      label: 'Research 1',
      workspaceRoot: '/repo/c',
      workspaceKey: 'local://c',
    }),
    remoteWorkspace({
      id: 'ws_444444444444',
      label: 'Team Remote',
      workspaceRoot: '/remote/c',
      workspaceKey: 'ssh://c',
    }),
  ];

  assert.equal(nextExplorationWorkspaceLabel(labels, 'presentation'), 'Presentation 3');
  assert.equal(nextExplorationWorkspaceLabel(labels, 'academic-research'), 'Research 2');
});

test('nextExplorationWorkspaceLabel supports admin-published template categories', () => {
  const labels = [
    localWorkspace({
      id: 'ws_111111111111',
      label: 'Data Analysis 1',
      workspaceRoot: '/repo/a',
      workspaceKey: 'local://a',
    }),
  ];

  assert.equal(nextExplorationWorkspaceLabel(labels, 'data-analysis'), 'Data Analysis 2');
});

test('nextExplorationWorkspaceLabel ignores legacy duplicate exploration names for new labels', () => {
  const labels = [
    localWorkspace({
      id: 'ws_111111111111',
      label: 'Exploration',
      workspaceRoot: '/repo/a',
      workspaceKey: 'local://a',
    }),
    localWorkspace({
      id: 'ws_222222222222',
      label: 'Exploration',
      workspaceRoot: '/repo/b',
      workspaceKey: 'local://b',
    }),
  ];

  assert.equal(
    nextExplorationWorkspaceLabel(labels, 'general'),
    `${EXPLORATION_WORKSPACE_LABEL_PREFIX_BY_CATEGORY.general} 1`,
  );
});
