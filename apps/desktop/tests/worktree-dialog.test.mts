import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeWorktreeDialogText,
  settleWorktreePostCommitEffects,
  worktreeBranchNameAfterWorkspaceNameChange,
  worktreeBranchNameFromWorkspaceName,
  mainProjectName,
  suggestWorktreeName,
  worktreeRequestForProject,
  WORKTREE_NAME_WORDS,
} from '../src/renderer/src/features/workspace/lib/worktree-dialog.ts';
import {
  MAX_WORKTREE_PATH_SEGMENT_BYTES,
  safeWorktreePathSegment,
} from '../src/shared/worktree-path.ts';

test('workspace names produce compact Git-safe branch suggestions', () => {
  assert.equal(worktreeBranchNameFromWorkspaceName('  Dev Test MR Review  '), 'dev-test-mr-review');
  assert.equal(worktreeBranchNameFromWorkspaceName('Feature: auth / session'), 'feature-auth-session');
  assert.equal(worktreeBranchNameFromWorkspaceName('工作区 测试'), '工作区-测试');
});

test('worktrees are named after their project with a random word, never the prompt', () => {
  const first = () => 0;
  assert.equal(suggestWorktreeName('Cairnly', [], first), `cairnly-${WORKTREE_NAME_WORDS[0]}`);
  assert.equal(suggestWorktreeName('General 2', [], first), `general-2-${WORKTREE_NAME_WORDS[0]}`);
  // Names already in use are skipped, case-insensitively, then numbered.
  assert.equal(suggestWorktreeName('cairnly', [`Cairnly-${WORKTREE_NAME_WORDS[0]}`], first), `cairnly-${WORKTREE_NAME_WORDS[1]}`);
  const everyWord = WORKTREE_NAME_WORDS.map((word) => `cairnly-${word}`);
  assert.equal(suggestWorktreeName('cairnly', everyWord, first), `cairnly-${WORKTREE_NAME_WORDS[0]}-2`);
  assert.equal(new Set(WORKTREE_NAME_WORDS).size, WORKTREE_NAME_WORDS.length, 'no duplicate words');

  const request = worktreeRequestForProject('cairnly', [], () => 0.5);
  assert.match(request.workspaceName, /^cairnly-[a-z]+$/);
  assert.equal(request.branchName, request.workspaceName);
});

test('a worktree of a worktree is still named after the main project', () => {
  const labels = new Map([['ws_main', 'cairnly']]);
  const labelOf = (id: string) => labels.get(id);
  assert.equal(mainProjectName({ label: 'cairnly' }, labelOf), 'cairnly');
  assert.equal(mainProjectName({ label: 'cairnly-otter', worktree: { sourceWorkspaceId: 'ws_main', sourceWorkspaceRoot: '/src/cairnly' } }, labelOf), 'cairnly');
  // Its project isn't open here: the main checkout's folder name.
  assert.equal(mainProjectName({ label: 'ab-lynx', worktree: { sourceWorkspaceId: 'ws_gone', sourceWorkspaceRoot: '/src/ab/' } }, labelOf), 'ab');
  assert.equal(mainProjectName({ label: 'ab-lynx', worktree: { sourceWorkspaceId: null } }, labelOf), 'ab-lynx');
});

test('workspace-name edits update an automatic branch without overwriting a manual branch', () => {
  assert.equal(
    worktreeBranchNameAfterWorkspaceNameChange('Review API', 'old-name', false),
    'review-api',
  );
  assert.equal(
    worktreeBranchNameAfterWorkspaceNameChange('Review API', 'feat/custom-review', true),
    'feat/custom-review',
  );
});

test('a transient undefined branch draft cannot escape into trim call sites', () => {
  const branch = worktreeBranchNameAfterWorkspaceNameChange(
    'Review API',
    undefined as never,
    true,
  );

  assert.equal(branch.trim(), '');
  assert.equal(normalizeWorktreeDialogText(undefined).trim(), '');
  assert.equal(normalizeWorktreeDialogText(false).trim(), '');
  assert.equal(worktreeBranchNameFromWorkspaceName(undefined).trim(), '');
});

test('location previews use Windows-safe managed path leaves', () => {
  assert.equal(safeWorktreePathSegment('My workspace: one'), 'My workspace- one');
  assert.equal(safeWorktreePathSegment('../'), 'worktree');
  assert.equal(safeWorktreePathSegment('feat\\windows:name'), 'feat-windows-name');
  assert.equal(safeWorktreePathSegment('CON'), '_CON');
  assert.equal(safeWorktreePathSegment('lpt9.txt   '), '_lpt9.txt');
});

test('long location previews use a stable hash suffix and UTF-8 byte cap', () => {
  const name = '工作区'.repeat(100);
  const segment = safeWorktreePathSegment(name);

  assert.equal(Buffer.byteLength(segment, 'utf8') <= MAX_WORKTREE_PATH_SEGMENT_BYTES, true);
  assert.match(segment, /-[0-9a-f]{12}$/);
  assert.equal(safeWorktreePathSegment(name), segment);
  assert.notEqual(safeWorktreePathSegment(`${name}x`), segment);
});

test('post-commit effects continue after synchronous, asynchronous, and reporting failures', async () => {
  const calls: string[] = [];
  const failures: string[] = [];

  await assert.doesNotReject(() => settleWorktreePostCommitEffects([
    {
      label: 'first',
      run: () => {
        calls.push('first');
        throw new Error('sync failure');
      },
    },
    {
      label: 'second',
      run: async () => {
        calls.push('second');
        throw new Error('async failure');
      },
    },
    {
      label: 'last',
      run: () => {
        calls.push('last');
      },
    },
  ], (label) => {
    failures.push(label);
    if (label === 'first') throw new Error('reporting failed');
  }));

  assert.deepEqual(calls, ['first', 'second', 'last']);
  assert.deepEqual(failures, ['first', 'second']);
});

test('leaving a Space during post-commit refresh prevents subsequent navigation', async () => {
  let current = true;
  const calls: string[] = [];
  await settleWorktreePostCommitEffects([
    { label: 'refresh', run: async () => { calls.push('refresh'); await Promise.resolve(); current = false; } },
    { label: 'navigate', run: () => { calls.push('navigate'); } },
  ], () => assert.fail('No refresh failed'), () => current);
  assert.deepEqual(calls, ['refresh']);
  await settleWorktreePostCommitEffects([
    { label: 'navigate', run: () => { calls.push('navigate'); } },
  ], () => assert.fail('No refresh failed'), () => current);
  assert.deepEqual(calls, ['refresh'], 'An already superseded result has no UI effects');
});
