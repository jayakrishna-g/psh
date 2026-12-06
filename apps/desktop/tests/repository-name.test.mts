import assert from 'node:assert/strict';
import test from 'node:test';

import { repositoryDisplayName } from '../src/renderer/src/features/git/lib/repository-name.ts';

const remote = (name: string, projectPath: string) => ({ name, url: `git@gitlab.test:${projectPath}.git`, host: 'gitlab.test', projectPath });

test('a repository is named for its origin project', () => {
  assert.equal(repositoryDisplayName({
    remotes: [remote('upstream', 'platform/cairnly'), remote('origin', 'acme/ai_tools')],
    gitCommonDir: '/Users/ada/DEV/cairnly/.git',
    root: '/Users/ada/DEV/cairnly',
  }), 'ai_tools');
});

test('without an origin, the first remote names it', () => {
  assert.equal(repositoryDisplayName({
    remotes: [remote('gitlab', 'group/sub/runtime.git')],
    gitCommonDir: '/repos/runtime/.git',
    root: '/repos/runtime',
  }), 'runtime');
});

test('a worktree without remotes still answers with its repository, not itself', () => {
  assert.equal(repositoryDisplayName({
    remotes: [],
    gitCommonDir: '/Users/ada/DEV/cairnly/.git',
    root: '/Users/ada/DEV/cairnly.worktrees/cairnly/ui-improvements',
  }), 'cairnly');
});

test('a bare or unusual layout falls back to the checkout folder', () => {
  assert.equal(repositoryDisplayName({ remotes: [], gitCommonDir: '/srv/git/tools.git', root: '/srv/checkouts/tools' }), 'tools');
  assert.equal(repositoryDisplayName(null), null);
});
