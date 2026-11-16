import assert from 'node:assert/strict';
import test from 'node:test';

import { worktreeFieldsForSave } from '../src/renderer/src/features/scheduled-tasks/types.ts';
import { isGitRepository } from '../src/renderer/src/features/workspace/lib/repository-state.ts';

test('nothing is sent while the Git inspection has not answered', () => {
  // The bug this exists for: gating the fields on "known to be a repository"
  // sends worktree_enabled:false and nulls the branch, so editing a worktree
  // task's title before the answer arrived gave up the setting silently and
  // sent its next run back into the project folder.
  assert.deepEqual(worktreeFieldsForSave(null, true, 'feat/x', 'main'), {});
  assert.deepEqual(worktreeFieldsForSave(null, false, '', ''), {});
});

test('a project with no repository saves the setting off', () => {
  assert.deepEqual(worktreeFieldsForSave(false, true, 'feat/x', 'main'), {
    worktree_enabled: false,
    worktree_branch: null,
    worktree_base_ref: null,
  });
});

test('a repository saves what the form asked for', () => {
  assert.deepEqual(worktreeFieldsForSave(true, true, 'feat/nightly', 'origin/main'), {
    worktree_enabled: true,
    worktree_branch: 'feat/nightly',
    worktree_base_ref: 'origin/main',
  });
});

test('turning the setting off travels, so a task can go back to its folder', () => {
  assert.deepEqual(worktreeFieldsForSave(true, false, 'feat/nightly', 'origin/main'), {
    worktree_enabled: false,
    worktree_branch: null,
    worktree_base_ref: null,
  });
});

test('blank branch and base are sent as null, and whitespace is trimmed', () => {
  assert.deepEqual(worktreeFieldsForSave(true, true, '   ', '  '), {
    worktree_enabled: true,
    worktree_branch: null,
    worktree_base_ref: null,
  });
  assert.deepEqual(worktreeFieldsForSave(true, true, '  feat/x  ', ' main '), {
    worktree_enabled: true,
    worktree_branch: 'feat/x',
    worktree_base_ref: 'main',
  });
});

// The value the save above is gated on. "Not a repository" and "could not
// find out" look alike in the Runtime's answer, and only the second may leave
// the setting alone, so the two are kept apart here rather than at the form.

const base = {
  workspaceId: 'ws_1',
  workspaceRoot: '/projects/app',
  identity: null,
  worktree: null,
  error: null,
  runtimeUrl: 'http://127.0.0.1:1',
};

test('a failed Git inspection is unknown, not "not a repository"', () => {
  // The bug: an error with no identity is shaped exactly like a plain folder.
  // Read as false it hid the toggle, and the next save sent
  // worktree_enabled:false -- a worktree task giving up its checkout because
  // git was missing or a read timed out.
  assert.equal(isGitRepository({ ...base, error: 'git not found' }, true), null);
  assert.deepEqual(worktreeFieldsForSave(null, true, 'feat/x', 'main'), {});
});

test('a settled answer with no identity is a plain folder', () => {
  assert.equal(isGitRepository({ ...base }, true), false);
});

test('an identity makes it a repository', () => {
  assert.equal(
    isGitRepository({ ...base, identity: { remotes: [] } as never }, true),
    true,
  );
});

test('no answer yet is unknown until the query settles', () => {
  assert.equal(isGitRepository(null, false), null);
  assert.equal(isGitRepository(null, true), false);
});
