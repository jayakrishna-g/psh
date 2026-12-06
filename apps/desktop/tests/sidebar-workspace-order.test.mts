import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkspaceSummary } from 'cairnly-runtime-bindings/types';

import {
  groupAndSortWorkspacesForSidebar,
  groupProjectsByRepository,
  isExplorationWorkspace,
  repositoryGroupTitle,
  isWorkspaceGitWorktree,
  sortRemoteWorkspacesForSidebar,
  type SidebarWorkspaceSummary,
} from '../src/renderer/src/shell/sidebar-workspace-order.ts';

function workspace(
  overrides: Partial<SidebarWorkspaceSummary> = {},
): SidebarWorkspaceSummary {
  return {
    id: 'ws_000000000001',
    workspace_root: '/tmp/project',
    workspace_key: 'local://%2Ftmp%2Fproject',
    label: 'Project',
    chat_count: 0,
    pinned_count: 0,
    last_chat_id: null,
    last_chat_title: null,
    last_updated_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    last_seen_at: '2026-01-01T00:00:00.000Z',
    last_client: 'desktop',
    worktree: null,
    ...overrides,
  };
}

test('no-project conversations never become project folders, even when the old Pet workspace was pinned', () => {
  const groups = groupAndSortWorkspacesForSidebar([
    workspace({ id: 'pet', label: 'Pet', is_projectless: true }),
    workspace({ id: 'project', label: 'Project' }),
  ], { pinned: 'recent', exploration: 'recent', mrHubLocal: 'recent', local: 'recent' }, new Set(['pet']));
  assert.deepEqual(groups.noProjectWorkspaces?.map((item) => item.id), ['pet']);
  assert.deepEqual(groups.pinnedWorkspaces, []);
  assert.deepEqual(groups.localWorkspaces.map((item) => item.id), ['project']);
});

test('explicit exploration metadata wins over path and label guesses', () => {
  assert.equal(isExplorationWorkspace(workspace({
    workspace_root: '/Users/example/.cairnly-workspaces/manual-project',
    label: 'Exploration',
    exploration_category: null,
  })), false);

  assert.equal(isExplorationWorkspace(workspace({
    workspace_root: '/Users/example/Documents/research',
    label: 'Research notes',
    exploration_category: 'academic-research',
  })), true);
});

test('legacy summaries still use the path and label compatibility fallback', () => {
  const legacyWorkspace: WorkspaceSummary = workspace({
    workspace_root: '/Users/example/.cairnly-workspaces/legacy-exploration',
  });
  delete (legacyWorkspace as Partial<SidebarWorkspaceSummary>).exploration_category;

  assert.equal(isExplorationWorkspace(legacyWorkspace), true);
  assert.equal(isExplorationWorkspace(workspace({
    label: 'Exploration 2',
    exploration_category: undefined,
  })), true);
});

test('worktree metadata prevents an exploration classification', () => {
  assert.equal(isExplorationWorkspace(workspace({
    exploration_category: 'general',
    worktree: {
      sourceWorkspaceId: 'ws_000000000002',
      workspaceName: 'Feature', worktreeId: 'incarnation',
      sourceWorkspaceRoot: '/tmp/source',
      gitCommonDir: '/tmp/source/.git',
      branch: 'feat/test',
      baseRef: 'origin/master',
      path: '/tmp/worktree',
    },
  })), false);
});

test('observed Git topology classifies externally created worktrees', () => {
  const externalWorktree = workspace({
    exploration_category: 'general',
    git_identity: {
      remotes: [],
      branch: 'feature/external',
      detached: false,
      isWorktree: true,
      inspectedAt: '2026-08-23T00:00:00.000Z',
    },
  });

  assert.equal(isWorkspaceGitWorktree(externalWorktree), true);
  assert.equal(isExplorationWorkspace(externalWorktree), false);
});

test('sorts workspaces independently within pinned, exploration, and local groups', () => {
  const groups = groupAndSortWorkspacesForSidebar([
    workspace({
      id: 'ws_local_old',
      label: 'Local old',
      last_updated_at: '2026-01-01T00:00:00.000Z',
      exploration_category: null,
    }),
    workspace({
      id: 'ws_exploration_new',
      label: 'Exploration new',
      last_updated_at: '2026-04-01T00:00:00.000Z',
      exploration_category: 'general',
    }),
    workspace({
      id: 'ws_pinned_old',
      label: 'Pinned old',
      last_updated_at: '2026-02-01T00:00:00.000Z',
      exploration_category: null,
    }),
    workspace({
      id: 'ws_local_new',
      label: 'Local new',
      last_updated_at: '2026-05-01T00:00:00.000Z',
      exploration_category: null,
    }),
    workspace({
      id: 'ws_exploration_old',
      label: 'Exploration old',
      last_updated_at: '2026-03-01T00:00:00.000Z',
      exploration_category: 'general',
    }),
    workspace({
      id: 'ws_pinned_new',
      label: 'Pinned new',
      last_updated_at: '2026-06-01T00:00:00.000Z',
      exploration_category: 'general',
    }),
  ], {
    pinned: 'recent',
    exploration: 'recent',
    local: 'recent',
  }, new Set(['ws_pinned_old', 'ws_pinned_new']));

  assert.deepEqual(
    groups.pinnedWorkspaces.map((item) => item.id),
    ['ws_pinned_new', 'ws_pinned_old'],
  );
  assert.deepEqual(
    groups.explorationWorkspaces.map((item) => item.id),
    ['ws_exploration_new', 'ws_exploration_old'],
  );
  assert.deepEqual(
    groups.localWorkspaces.map((item) => item.id),
    ['ws_local_new', 'ws_local_old'],
  );
});

test('alphabetical ordering is scoped to each workspace group', () => {
  const groups = groupAndSortWorkspacesForSidebar([
    workspace({ id: 'ws_local_z', label: 'Zulu', exploration_category: null }),
    workspace({ id: 'ws_exploration_a', label: 'Alpha', exploration_category: 'general' }),
    workspace({ id: 'ws_local_a', label: 'Alpha', exploration_category: null }),
    workspace({ id: 'ws_exploration_z', label: 'Zulu', exploration_category: 'general' }),
  ], {
    pinned: 'name',
    exploration: 'name',
    local: 'name',
  }, new Set());

  assert.deepEqual(
    groups.explorationWorkspaces.map((item) => item.id),
    ['ws_exploration_a', 'ws_exploration_z'],
  );
  assert.deepEqual(
    groups.localWorkspaces.map((item) => item.id),
    ['ws_local_a', 'ws_local_z'],
  );
});

test('each workspace group keeps an independent sort mode', () => {
  const groups = groupAndSortWorkspacesForSidebar([
    workspace({
      id: 'ws_local_z',
      label: 'Zulu',
      last_updated_at: '2026-05-01T00:00:00.000Z',
      exploration_category: null,
    }),
    workspace({
      id: 'ws_local_a',
      label: 'Alpha',
      last_updated_at: '2026-01-01T00:00:00.000Z',
      exploration_category: null,
    }),
    workspace({
      id: 'ws_exploration_z',
      label: 'Zulu',
      last_updated_at: '2026-05-01T00:00:00.000Z',
      exploration_category: 'general',
    }),
    workspace({
      id: 'ws_exploration_a',
      label: 'Alpha',
      last_updated_at: '2026-01-01T00:00:00.000Z',
      exploration_category: 'general',
    }),
  ], {
    pinned: 'created',
    exploration: 'name',
    local: 'recent',
  }, new Set());

  assert.deepEqual(
    groups.explorationWorkspaces.map((item) => item.id),
    ['ws_exploration_a', 'ws_exploration_z'],
  );
  assert.deepEqual(
    groups.localWorkspaces.map((item) => item.id),
    ['ws_local_z', 'ws_local_a'],
  );
});

test('remote host groups honor their own sort mode', () => {
  const remotes = [
    {
      id: 'remote-old',
      label: 'Zulu',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'remote-new',
      label: 'Alpha',
      createdAt: '2026-02-01T00:00:00.000Z',
      updatedAt: '2026-03-01T00:00:00.000Z',
    },
  ];

  assert.deepEqual(
    sortRemoteWorkspacesForSidebar(remotes, 'name').map((item) => item.id),
    ['remote-new', 'remote-old'],
  );
  assert.deepEqual(
    sortRemoteWorkspacesForSidebar(remotes, 'recent').map((item) => item.id),
    ['remote-new', 'remote-old'],
  );
});

const repo = (commonDir: string, isWorktree = false) => ({
  git_identity: { remotes: [], branch: null, detached: false, isWorktree, gitCommonDir: commonDir, inspectedAt: '2026-10-06T00:00:00.000Z' },
});
const facts = (project: SidebarWorkspaceSummary) => ({ id: project.id, worktree: project.worktree, identity: project.git_identity });

test('a repository groups its main checkout with its worktrees, main checkout first', () => {
  const ordered = [
    workspace({ id: 'wt-ui', label: 'ui-improvements', ...repo('/dev/cairnly/.git', true) }),
    workspace({ id: 'solo', label: 'notes' }),
    workspace({ id: 'cairnly', label: 'cairnly', ...repo('/dev/cairnly/.git/') }),
    workspace({ id: 'wt-mcp', label: 'global-mcp', worktree: { gitCommonDir: '/dev/cairnly/.git' } as SidebarWorkspaceSummary['worktree'] }),
  ];
  const groups = groupProjectsByRepository(ordered, 'recent', facts);
  // The repository sits where its most recent project did; standalone projects are groups of one.
  assert.deepEqual(groups.map((group) => group.projects.map((project) => project.id)), [
    ['cairnly', 'wt-ui', 'wt-mcp'],
    ['solo'],
  ]);
  assert.equal(groups[0]!.main?.id, 'cairnly');
  assert.equal(repositoryGroupTitle(groups[0]!, facts), 'cairnly');
});

test('by name, a repository files under its main checkout', () => {
  const ordered = [
    workspace({ id: 'wt-a', label: 'a-feature', ...repo('/dev/cairnly/.git', true) }),
    workspace({ id: 'notes', label: 'notes' }),
    workspace({ id: 'cairnly', label: 'cairnly', ...repo('/dev/cairnly/.git') }),
  ];
  assert.deepEqual(
    groupProjectsByRepository(ordered, 'name', facts).map((group) => group.projects[0]!.id),
    ['notes', 'cairnly'],
  );
});

test('worktrees without their main checkout stay together, named for the repository folder', () => {
  const groups = groupProjectsByRepository([
    workspace({ id: 'wt-1', label: 'sample', ...repo('/dev/acme_vision/.git', true) }),
    workspace({ id: 'wt-2', label: 'yak', ...repo('/dev/acme_vision/.git', true) }),
  ], 'recent', facts);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.main, null);
  assert.deepEqual(groups[0]!.projects.map((project) => project.id), ['wt-1', 'wt-2']);
  assert.equal(repositoryGroupTitle(groups[0]!, facts), 'acme_vision');
});

test('a group holding a pinned project comes first', () => {
  const groups = groupProjectsByRepository([
    workspace({ id: 'recent', label: 'recent' }),
    workspace({ id: 'cairnly', label: 'cairnly', ...repo('/dev/cairnly/.git') }),
    workspace({ id: 'wt', label: 'wt', ...repo('/dev/cairnly/.git', true) }),
  ], 'recent', facts, (project) => project.id === 'wt');
  assert.deepEqual(groups.map((group) => group.projects.map((project) => project.id)), [['cairnly', 'wt'], ['recent']]);
  assert.equal(groups[0]!.pinned, true);
});
