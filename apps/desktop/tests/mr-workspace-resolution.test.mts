import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeWorkspaceGitRemote } from '../src/shared/workspace-git.ts';
import {
  resolveMrWorkspace,
  type MrWorkspaceCandidate,
} from '../src/renderer/src/features/mr-hub/lib/mr-workspace-resolution.ts';

const repository = normalizeWorkspaceGitRemote(
  'origin',
  'https://gitlab.example.com/group/repo.git',
)!;

function candidate(
  id: string,
  branch: string,
  options: Partial<MrWorkspaceCandidate> = {},
): MrWorkspaceCandidate {
  return {
    id,
    label: id,
    workspaceRoot: `/work/${id}`,
    kind: 'local',
    updatedAt: '2026-08-23T00:00:00.000Z',
    connected: true,
    gitIdentity: {
      remotes: [repository],
      branch,
      detached: false,
      inspectedAt: '2026-08-23T00:00:00.000Z',
    },
    ...options,
  };
}

test('normalizes credential-bearing HTTPS and SCP remotes without secrets', () => {
  const https = normalizeWorkspaceGitRemote(
    'origin',
    'https://oauth2:super-secret@gitlab.example.com/group/repo.git',
  );
  assert.deepEqual(https, {
    name: 'origin',
    url: 'https://gitlab.example.com/group/repo.git',
    host: 'gitlab.example.com',
    projectPath: 'group/repo',
  });
  assert.deepEqual(
    normalizeWorkspaceGitRemote('origin', 'git@gitlab.example.com:group/repo.git'),
    {
      name: 'origin',
      url: 'git@gitlab.example.com:group/repo.git',
      host: 'gitlab.example.com',
      projectPath: 'group/repo',
    },
  );
});

test('uses a workspace already on the MR branch', () => {
  const result = resolveMrWorkspace(
    [candidate('main', 'master'), candidate('review', 'feature/review', { isWorktree: true })],
    repository,
    'feature/review',
  );
  assert.equal(result.kind, 'workspace');
  assert.equal(result.kind === 'workspace' ? result.workspace.id : null, 'review');
});

test('uses the base repository to create a worktree when no workspace is on the branch', () => {
  const result = resolveMrWorkspace(
    [candidate('old-worktree', 'feature/old', { isWorktree: true }), candidate('repo', 'master')],
    repository,
    'feature/review',
  );
  assert.equal(result.kind, 'repository');
  assert.equal(result.kind === 'repository' ? result.workspace.id : null, 'repo');
});

test('falls back to isolated checkout when no origin repository matches', () => {
  const other = normalizeWorkspaceGitRemote('origin', 'https://gitlab.example.com/group/other.git')!;
  const result = resolveMrWorkspace([candidate('repo', 'master')], other, 'feature/review');
  assert.deepEqual(result, { kind: 'checkout' });
});
