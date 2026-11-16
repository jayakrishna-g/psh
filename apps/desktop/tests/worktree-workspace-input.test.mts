import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAttachWorktreeWorkspaceIpc,
  parseCreateWorktreeWorkspaceIpc,
} from '../src/main/ipc/worktree-workspace-input.ts';
import { parseRenameRemoteWorkspaceRequest } from '../src/main/ssh/ipc-validation.ts';

const owner = { accountId: 'alice', runtimeUrl: 'http://local.test', generation: 3 };

test('worktree IPC validation supports typed branch bases and rejects arbitrary arguments', () => {
  assert.deepEqual(parseCreateWorktreeWorkspaceIpc({
    owner,
    sourceWorkspaceId: 'ws_0123456789ab',
    request: { workspaceName: 'parallel task', branchName: 'parallel-task' },
  }), {
    owner,
    sourceWorkspaceId: 'ws_0123456789ab',
    request: { workspaceName: 'parallel task', branchName: 'parallel-task' },
  });
  assert.deepEqual(parseCreateWorktreeWorkspaceIpc({
    owner,
    sourceWorkspaceId: 'ws_0123456789ab',
    request: { workspaceName: 'MR', branchName: 'feature', baseRef: 'origin/main', allowExistingBranch: true, fetchRemote: 'origin' },
  }).request, { workspaceName: 'MR', branchName: 'feature', baseRef: 'origin/main', allowExistingBranch: true, fetchRemote: 'origin' });
  assert.throws(
    () => parseCreateWorktreeWorkspaceIpc({
      owner,
      sourceWorkspaceId: 'ws_0123456789ab',
      request: { workspaceName: 'parallel task', branchName: 'parallel-task', args: ['--force'] },
    }),
    /unexpected field.*args/i,
  );
});

test('remote workspace rename validation trims labels and rejects empty names', () => {
  assert.deepEqual(parseRenameRemoteWorkspaceRequest({
    id: 'ws_0123456789ab',
    label: '  Remote project  ',
  }), {
    id: 'ws_0123456789ab',
    label: 'Remote project',
  });
  assert.throws(
    () => parseRenameRemoteWorkspaceRequest({
      id: 'ws_0123456789ab',
      label: '   ',
    }),
    /label cannot be empty/i,
  );
});

test('worktree IPC validation accepts an optional custom location', () => {
  assert.deepEqual(parseCreateWorktreeWorkspaceIpc({
    owner,
    sourceWorkspaceId: 'ws_0123456789ab',
    request: {
      workspaceName: 'parallel task',
      branchName: 'parallel-task',
      location: '  ~/worktrees/parallel-task  ',
    },
  }), {
    owner,
    sourceWorkspaceId: 'ws_0123456789ab',
    request: {
      workspaceName: 'parallel task',
      branchName: 'parallel-task',
      location: '~/worktrees/parallel-task',
    },
  });
  assert.throws(
    () => parseCreateWorktreeWorkspaceIpc({
      owner,
      sourceWorkspaceId: 'ws_0123456789ab',
      request: {
        workspaceName: 'parallel task',
        branchName: 'parallel-task',
        location: false,
      },
    }),
    /location must be a non-empty string/i,
  );
});

test('worktree IPC rejects missing or malformed action ownership before dispatch', () => {
  const payload = { sourceWorkspaceId: 'source', request: { workspaceName: 'Feature', branchName: 'feature' } };
  for (const invalid of [undefined, null, [], {}, { ...owner, accountId: '' }, { ...owner, runtimeUrl: '' },
    { ...owner, generation: -1 }, { ...owner, generation: 0.5 }, { ...owner, generation: '3' },
    { ...owner, generation: Number.MAX_SAFE_INTEGER + 1 }, { ...owner, token: 'unexpected' }]) {
    assert.throws(() => parseCreateWorktreeWorkspaceIpc({ ...payload, owner: invalid }));
  }
  assert.deepEqual(parseCreateWorktreeWorkspaceIpc({ ...payload, owner: { ...owner, generation: 0 } }).owner,
    { accountId: 'alice', runtimeUrl: 'http://local.test', generation: 0 });
});

// Adopting a worktree the Runtime already made takes a folder, not a request,
// and crosses the same boundary, so it gets the same strictness.
test('attach IPC validation takes a folder and a name, and rejects anything else', () => {
  assert.deepEqual(parseAttachWorktreeWorkspaceIpc({
    owner, sourceWorkspaceId: 'ws_0123456789ab', workspaceRoot: '/w/checkout', label: '  Nightly  ',
  }), { owner, sourceWorkspaceId: 'ws_0123456789ab', workspaceRoot: '/w/checkout', label: 'Nightly' });

  const base = { owner, sourceWorkspaceId: 'ws_0123456789ab', workspaceRoot: '/w/c', label: 'x' };
  assert.throws(() => parseAttachWorktreeWorkspaceIpc({ ...base, extra: 1 }), /unexpected field/i);
  assert.throws(() => parseAttachWorktreeWorkspaceIpc({ ...base, workspaceRoot: '' }), /non-empty/i);
  // A NUL would truncate the path below this, so it never gets that far.
  assert.throws(() => parseAttachWorktreeWorkspaceIpc({ ...base, workspaceRoot: '/w/a\u0000b' }), /NUL/);
  assert.throws(() => parseAttachWorktreeWorkspaceIpc({ ...base, label: '   ' }), /non-empty/i);
  assert.throws(
    () => parseAttachWorktreeWorkspaceIpc({ ...base, owner: { ...owner, generation: -1 } }),
    /non-negative/i,
  );
});
