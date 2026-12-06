import assert from 'node:assert/strict';
import test from 'node:test';

import {
  gitlabProjectInitial,
  indexClonedGitlabProjects,
  proposedClonePath,
} from '../src/renderer/src/routes/_app/workspace/add/-components/gitlab-project-state.ts';

test('GitLab project state indexes exact project matches for the selected machine', () => {
  const projects = indexClonedGitlabProjects(
    [
      {
        workspaceId: 'local-project',
        workspaceRoot: '/Users/test/Code/group/project',
        gitIdentity: {
          remotes: [
            {
              name: 'origin',
              url: 'git@gitlab.example:group/project.git',
              host: 'gitlab.example',
              projectPath: 'group/project',
            },
            {
              name: 'mirror',
              url: 'git@other.example:group/other.git',
              host: 'other.example',
              projectPath: 'group/other',
            },
          ],
        },
      },
    ],
    'https://gitlab.example',
  );

  assert.deepEqual(projects.get('group/project'), {
    workspaceId: 'local-project',
    workspaceRoot: '/Users/test/Code/group/project',
  });
  assert.equal(projects.has('group/other'), false);
});

test('GitLab project state formats initials and proposed clone paths', () => {
  assert.equal(gitlabProjectInitial(' cairnly'), 'C');
  assert.equal(proposedClonePath('~/Code/', 'group/cairnly'), '~/Code/group/cairnly');
});


test('Runtime catalog paths match GitLab subpath installs and prefer primary clones over linked worktrees', () => {
  const identity = { remotes: [{ name: 'origin', url: 'https://gitlab.test/gitlab/group/repo.git', host: 'gitlab.test', projectPath: 'gitlab/group/repo' }] };
  const projects = indexClonedGitlabProjects([
    { workspaceId: 'linked', workspaceRoot: '/linked', gitIdentity: { ...identity, isWorktree: true } },
    { workspaceId: 'primary', workspaceRoot: '/clone', gitIdentity: { ...identity, isWorktree: false } },
    { workspaceId: 'missing', workspaceRoot: '/missing', gitIdentity: null },
  ], 'https://gitlab.test/gitlab');
  assert.deepEqual(projects.get('group/repo'), { workspaceId: 'primary', workspaceRoot: '/clone' });
  assert.equal(projects.size, 1);
});
