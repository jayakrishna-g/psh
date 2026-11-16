import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPatchCacheKey, parseRenderablePatch } from '../src/renderer/src/features/git/lib/diff-rendering.ts';
import { resolveGitQuickAction } from '../src/renderer/src/features/git/lib/git-smart-actions.ts';
import type { GitStatus } from '../src/shared/git-types.ts';

test('buildPatchCacheKey is stable and scope-sensitive', () => {
  const patch = 'diff --git a/a.ts b/a.ts\nindex 1111111..2222222 100644\n--- a/a.ts\n+++ b/a.ts\n';

  assert.equal(buildPatchCacheKey(patch, 'selected'), buildPatchCacheKey(`\n${patch}\n`, 'selected'));
  assert.notEqual(buildPatchCacheKey(patch, 'selected'), buildPatchCacheKey(patch, 'all'));
});

test('parseRenderablePatch returns parsed files or raw fallback', () => {
  const parsed = parseRenderablePatch(
    [
      'diff --git a/a.ts b/a.ts',
      'index 1111111..2222222 100644',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n'),
    'test',
  );
  const fallback = parseRenderablePatch('not a patch', 'test');

  assert.equal(parsed?.kind, 'files');
  assert.equal(parsed?.kind === 'files' ? parsed.files.length : 0, 1);
  assert.equal(fallback?.kind, 'raw');
});

function repoStatus(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    is_repo: true,
    branch: 'feature/git-panel',
    upstream: 'origin/feature/git-panel',
    ahead: 0,
    behind: 0,
    hasUpstream: true,
    files: [],
    ...overrides,
  };
}

test('resolveGitQuickAction follows T3-style ship priorities', () => {
  assert.deepEqual(resolveGitQuickAction(null, false, false), {
    kind: 'hint',
    label: 'Commit',
    disabled: true,
    hint: 'Not a Git repository.',
  });
  assert.equal(
    resolveGitQuickAction(repoStatus({ files: [{ path: 'a.ts', status: 'M' }] }), false, true).label,
    'Commit, push & MR',
  );
  assert.equal(resolveGitQuickAction(repoStatus({ ahead: 1 }), false, false).label, 'Push');
  assert.equal(resolveGitQuickAction(repoStatus({ behind: 1 }), false, true).label, 'Pull first');
  assert.equal(resolveGitQuickAction(repoStatus({ ahead: 1, behind: 1 }), false, true).label, 'Sync branch');
});

test('resolveGitShipMenu blocks every pushing action on a behind, diverged or detached branch', async () => {
  const { resolveGitShipMenu } = await import('../src/renderer/src/features/git/lib/git-smart-actions.ts');
  const ready = { canCommit: true, hasGitLab: true };
  assert.deepEqual(resolveGitShipMenu({ branch: 'feat/x', ahead: 1, behind: 0 }, ready), {
    commitPush: true,
    commitPushMr: true,
    createMr: true,
    pushBlockedHint: null,
  });
  for (const status of [
    { branch: 'feat/x', ahead: 0, behind: 2 },
    { branch: 'feat/x', ahead: 1, behind: 1 },
    { branch: 'HEAD', ahead: 0, behind: 0 },
  ]) {
    const menu = resolveGitShipMenu(status, ready);
    assert.equal(menu.commitPush, false, JSON.stringify(status));
    assert.equal(menu.commitPushMr, false, JSON.stringify(status));
    assert.equal(menu.createMr, false, JSON.stringify(status));
    assert.ok(menu.pushBlockedHint, 'says why');
  }
  assert.notEqual(
    resolveGitShipMenu({ branch: 'feat/x', behind: 1, ahead: 1 }, ready).pushBlockedHint,
    resolveGitShipMenu({ branch: 'feat/x', behind: 1, ahead: 0 }, ready).pushBlockedHint,
    'diverged and behind read differently',
  );
});

test('resolveGitShipMenu needs staged changes to commit and GitLab to open an MR', async () => {
  const { resolveGitShipMenu } = await import('../src/renderer/src/features/git/lib/git-smart-actions.ts');
  const status = { branch: 'feat/x', ahead: 0, behind: 0 };
  assert.deepEqual(resolveGitShipMenu(status, { canCommit: false, hasGitLab: true }), {
    commitPush: false,
    commitPushMr: false,
    createMr: true,
    pushBlockedHint: null,
  });
  assert.deepEqual(resolveGitShipMenu(status, { canCommit: true, hasGitLab: false }), {
    commitPush: true,
    commitPushMr: false,
    createMr: false,
    pushBlockedHint: null,
  });
  assert.equal(resolveGitShipMenu(null, { canCommit: true, hasGitLab: true }).commitPush, false);
});
