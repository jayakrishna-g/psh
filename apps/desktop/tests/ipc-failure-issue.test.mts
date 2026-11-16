import assert from 'node:assert/strict';
import test from 'node:test';

import { createAppIssue } from '../src/shared/app-issues.ts';
import { IPC } from '../src/shared/channels.ts';
import {
  ipcFailureIssue,
  isBackgroundReadChannel,
} from '../src/main/issues/ipc-failure-issue.ts';
import {
  shouldShowIssueAsToast,
  type NotificationBlockers,
} from '../src/renderer/src/features/notifications/notification-rules.ts';

const noBlockers: NotificationBlockers = {
  gatewayReachable: true,
  updateRequired: false,
  runtimeErrorVisible: false,
};

const timeout = new Error(
  'Request timed out: GET http://127.0.0.1:54324/api/workspaces/ws_1/git/status?includeIgnored=false',
);

test('a failed background read is kept for Diagnostics, not toasted', () => {
  const issue = createAppIssue(ipcFailureIssue(IPC.gitStatus, timeout, [{ workspaceId: 'ws_1' }]));

  assert.equal(issue.title, 'Background refresh failed');
  assert.deepEqual(issue.presentation, { surface: 'diagnostic' });
  assert.equal(issue.dedupeKey, `ipc:${IPC.gitStatus}`);
  const details = issue.details as { channel: string; args: unknown[] };
  assert.equal(details.channel, IPC.gitStatus);
  assert.deepEqual(details.args, [{ workspaceId: 'ws_1' }]);
  assert.equal(shouldShowIssueAsToast(issue, noBlockers), false);
});

test('a failed action the user started still raises a toast', () => {
  const issue = createAppIssue(ipcFailureIssue(IPC.gitCheckout, new Error('checkout failed'), []));

  assert.equal(issue.title, 'Desktop action failed');
  assert.equal(issue.presentation, undefined);
  assert.equal(shouldShowIssueAsToast(issue, noBlockers), true);
});

test('only polls, probes and refreshes count as background reads', () => {
  for (const channel of [
    IPC.gitStatus,
    IPC.gitlabStatus,
    IPC.refreshWorkspaceGitStates,
    IPC.refreshWorkspaceGitIdentities,
    IPC.checkRemoteHostHealth,
    IPC.getRuntimeHealth,
    IPC.getSshTunnelInfo,
    IPC.runtimeHostOverview,
  ]) {
    assert.equal(isBackgroundReadChannel(channel), true, channel);
  }
  // Reads the user opens a menu or panel for, and every write, still toast.
  for (const channel of [IPC.gitBranches, IPC.gitWorktreeList, IPC.gitCheckout, IPC.gitCommit, IPC.gitPush]) {
    assert.equal(isBackgroundReadChannel(channel), false, channel);
  }
});

test('arguments that cannot be serialized are recorded as a marker', () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const issue = ipcFailureIssue(IPC.gitCheckout, new Error('x'), ['main', circular, null]);
  const details = issue.details as { channel: string; args: unknown[] };
  assert.equal(details.channel, IPC.gitCheckout);
  assert.deepEqual(details.args, ['main', '[unserializable]', null]);
});
