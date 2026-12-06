import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearAllNotifications,
  hasClearableNotifications,
} from '../src/renderer/src/features/notifications/notification-actions.ts';
import { notificationCopy } from '../src/renderer/src/features/notifications/notification-copy.ts';
import {
  DEFAULT_NOTIFICATION_POSITION,
  NETWORK_STATUS_TOAST_ID,
  globalBlockerKindForIssue,
  isChatScopedIssue,
  isConnectivityDependentIssue,
  isDiagnosticOnlyIssue,
  isDiagnosticSource,
  isQuietRuntimeIssue,
  selectIssuesToToast,
  shouldShowBlockingIssueBanner,
  shouldShowIssueAsToast,
  type NotificationBlockers,
} from '../src/renderer/src/features/notifications/notification-rules.ts';
import { createAppIssue } from '../src/shared/app-issues.ts';

const noBlockers: NotificationBlockers = {
  gatewayReachable: true,
  updateRequired: false,
  runtimeErrorVisible: false,
};

test('desktop notification center defaults to bottom-right', () => {
  assert.equal(DEFAULT_NOTIFICATION_POSITION, 'bottom-right');
});

test('network status notifications use the shared stack id', () => {
  assert.equal(NETWORK_STATUS_TOAST_ID, 'desktop:network-status');
});

test('clear all dismisses the Sonner stack without targeting one toast', () => {
  const calls: Array<string | number | undefined> = [];
  clearAllNotifications((id) => calls.push(id));
  assert.deepEqual(calls, [undefined]);
});

test('clear all preserves protected blocking toasts', () => {
  const calls: Array<string | number | undefined> = [];
  const protectedIds = new Set<string | number>([NETWORK_STATUS_TOAST_ID]);
  clearAllNotifications((id) => calls.push(id), ['a', NETWORK_STATUS_TOAST_ID, 'b'], protectedIds);
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(hasClearableNotifications([NETWORK_STATUS_TOAST_ID], protectedIds), false);
  assert.equal(hasClearableNotifications([NETWORK_STATUS_TOAST_ID, 'a'], protectedIds), true);
});

test('nonblocking issues toast unless a full-screen blocker owns the surface', () => {
  const issue = createAppIssue({
    source: 'renderer',
    severity: 'error',
    title: notificationCopy.runtime.interfaceErrorTitle,
    message: notificationCopy.runtime.interfaceErrorMessage,
  });

  assert.equal(shouldShowIssueAsToast(issue, noBlockers), true);
  assert.equal(shouldShowIssueAsToast(issue, { ...noBlockers, updateRequired: true }), false);
  assert.equal(shouldShowIssueAsToast(issue, { ...noBlockers, runtimeErrorVisible: true }), false);
});

test('machine-owned connection failures stay in Space recovery instead of the global toast stack', () => {
  for (const source of ['network', 'runtime'] as const) {
    const issue = createAppIssue({
      source,
      title: 'Build machine unavailable',
      message: 'Connection diagnostic',
      retryable: true,
      presentation: { surface: 'space', hostId: 'build-host' },
      actions: [{ id: 'diagnostics.copy', label: 'Copy diagnostics' }],
    });
    assert.deepEqual(selectIssuesToToast([issue], noBlockers, new Set(), false), [],
      'the shared Space notice owns recovery; do not duplicate it in a toast');
    assert.equal(shouldShowBlockingIssueBanner(issue, noBlockers), false,
      'one machine must not block other Spaces');
    assert.equal(issue.message, 'Connection diagnostic');
    assert.equal(issue.actions[0].id, 'diagnostics.copy', 'diagnostics remain available in the issue list');
  }
});

test('global renderer diagnostics do not become user-facing toasts', () => {
  const issue = createAppIssue({
    dedupeKey: 'renderer:diagnostic:window-error',
    source: 'renderer',
    severity: 'error',
    title: notificationCopy.runtime.interfaceErrorTitle,
    message: 'Cannot read properties of undefined',
    details: {
      diagnosticOnly: true,
      capture: 'window.error',
    },
  });

  assert.equal(isDiagnosticOnlyIssue(issue), true);
  assert.equal(shouldShowIssueAsToast(issue, noBlockers), false);
  assert.equal(shouldShowBlockingIssueBanner(issue, noBlockers), false);
});

test('gateway-down issues do not create duplicate issue toasts or blockers', () => {
  const issue = createAppIssue({
    source: 'network',
    severity: 'critical',
    title: notificationCopy.network.disconnectedTitle,
    message: notificationCopy.network.disconnectedMessage,
  });

  assert.equal(shouldShowIssueAsToast(issue, { ...noBlockers, gatewayReachable: false }), false);
  assert.equal(shouldShowBlockingIssueBanner(issue, { ...noBlockers, gatewayReachable: false }), false);
});

test('socket and mcp issues are diagnostic-only for global notifications', () => {
  for (const source of ['socket', 'mcp'] as const) {
    const issue = createAppIssue({
      source,
      severity: 'error',
      title: `${source} failed`,
      message: 'Network request failed',
    });

    assert.equal(isConnectivityDependentIssue(issue), true);
    assert.equal(isDiagnosticSource(issue), true);
    assert.equal(shouldShowIssueAsToast(issue, { ...noBlockers, gatewayReachable: false }), false);
    assert.equal(shouldShowIssueAsToast(issue, noBlockers), false);
  }
});

test('update issues stay quiet while the gateway is down but may toast when user-facing', () => {
  const issue = createAppIssue({
    source: 'update',
    severity: 'error',
    title: 'Update failed',
    message: 'Network request failed',
  });

  assert.equal(isConnectivityDependentIssue(issue), true);
  assert.equal(shouldShowIssueAsToast(issue, { ...noBlockers, gatewayReachable: false }), false);
  assert.equal(shouldShowIssueAsToast(issue, noBlockers), true);
});

test('chat-scoped and nonblocking runtime issues never become global notifications', () => {
  const chatIssue = createAppIssue({
    dedupeKey: 'chat:abc:runtime-error',
    source: 'runtime',
    severity: 'error',
    title: notificationCopy.runtime.chatRuntimeErrorTitle,
    message: 'Stream failed.',
    details: { chatId: 'abc' },
  });
  const runtimeIssue = createAppIssue({
    dedupeKey: 'runtime:host-message-error',
    source: 'runtime',
    severity: 'error',
    title: notificationCopy.runtime.issueTitle,
    message: 'Host message error.',
  });

  assert.equal(isChatScopedIssue(chatIssue), true);
  assert.equal(isQuietRuntimeIssue(runtimeIssue), true);
  assert.equal(shouldShowIssueAsToast(chatIssue, noBlockers), false);
  assert.equal(shouldShowBlockingIssueBanner(chatIssue, noBlockers), false);
  assert.equal(shouldShowIssueAsToast(runtimeIssue, noBlockers), false);
  assert.equal(shouldShowBlockingIssueBanner(runtimeIssue, noBlockers), false);
});

test('global blockers require an explicit blocker presentation', () => {
  const issue = createAppIssue({
    source: 'runtime',
    severity: 'critical',
    title: notificationCopy.runtime.issueTitle,
    message: 'Runtime cannot start.',
    presentation: { surface: 'global_blocker', kind: 'runtime_start_failed' },
  });
  const legacyCriticalRuntimeIssue = createAppIssue({
    source: 'runtime',
    severity: 'critical',
    title: notificationCopy.runtime.issueTitle,
    message: 'Legacy critical runtime issue.',
  });

  assert.equal(globalBlockerKindForIssue(issue), 'runtime_start_failed');
  assert.equal(shouldShowBlockingIssueBanner(issue, noBlockers), true);
  assert.equal(shouldShowBlockingIssueBanner(issue, { ...noBlockers, runtimeErrorVisible: true }), true);
  assert.equal(shouldShowBlockingIssueBanner(issue, { ...noBlockers, updateRequired: true }), false);
  assert.equal(shouldShowBlockingIssueBanner(legacyCriticalRuntimeIssue, noBlockers), false);
});

test('critical non-runtime issues do not claim the global runtime blocker', () => {
  const issue = createAppIssue({
    source: 'renderer',
    severity: 'critical',
    title: notificationCopy.runtime.interfaceErrorTitle,
    message: notificationCopy.runtime.interfaceErrorMessage,
  });

  assert.equal(shouldShowBlockingIssueBanner(issue, noBlockers), false);
});

test('authenticated machine failures yield to Space recovery but compatibility remains global', () => {
  const blockers = { ...noBlockers, localRuntimeIssuesInline: true };
  for (const kind of ['runtime_start_failed', 'runtime_unrecoverable', 'compatibility_blocker'] as const) {
    const issue = createAppIssue({ source: 'runtime', message: 'Needs recovery',
      presentation: { surface: 'global_blocker', kind } });
    assert.equal(shouldShowBlockingIssueBanner(issue, blockers), kind === 'compatibility_blocker');
    assert.equal(shouldShowBlockingIssueBanner(issue, noBlockers), true, 'Bootstrap before sign-in still offers global recovery');
  }
});

test('global runtime blocker kinds are the only issue blockers', () => {
  const repairRequired = createAppIssue({
    source: 'runtime',
    severity: 'critical',
    title: 'Runtime needs repair',
    message: 'Repair required.',
    presentation: { surface: 'global_blocker', kind: 'runtime_unrecoverable' },
  });
  const desktopCrash = createAppIssue({
    source: 'desktop',
    severity: 'critical',
    title: 'Desktop process error',
    message: 'Unhandled rejection.',
    presentation: { surface: 'diagnostic' },
  });
  const restartFailure = createAppIssue({
    source: 'runtime',
    severity: 'error',
    title: 'Runtime restart failed',
    message: 'Could not restart.',
    presentation: { surface: 'toast' },
  });

  assert.equal(shouldShowBlockingIssueBanner(repairRequired, noBlockers), true);
  assert.equal(shouldShowBlockingIssueBanner(desktopCrash, noBlockers), false);
  assert.equal(shouldShowBlockingIssueBanner(restartFailure, noBlockers), false);
  assert.equal(shouldShowIssueAsToast(restartFailure, noBlockers), true);
});

test('renderer reload does not replay the backlog: seed pass surfaces nothing, later issues toast once', () => {
  const backlog = [
    createAppIssue({ dedupeKey: 'renderer:err', source: 'renderer', severity: 'error', title: 'A', message: 'a' }),
    createAppIssue({ dedupeKey: 'socket:drop', source: 'socket', severity: 'error', title: 'B', message: 'b' }),
  ];
  const shown = new Set<string>();

  // First pass after hydration (the main-process backlog replayed on reload):
  // toast nothing, but record every existing issue as already-surfaced.
  const seedToasts = selectIssuesToToast(backlog, noBlockers, shown, true);
  assert.deepEqual(seedToasts, []);
  assert.equal(shown.size, 2);

  // A re-render with the same backlog must not toast anything.
  assert.deepEqual(selectIssuesToToast(backlog, noBlockers, shown, false), []);

  // A genuinely new issue arriving afterward toasts exactly once.
  const fresh = createAppIssue({ dedupeKey: 'renderer:new', source: 'renderer', severity: 'error', title: 'C', message: 'c' });
  const after = [fresh, ...backlog];
  const firstSeen = selectIssuesToToast(after, noBlockers, shown, false);
  assert.deepEqual(firstSeen.map((i) => i.dedupeKey), ['renderer:new']);
  assert.deepEqual(selectIssuesToToast(after, noBlockers, shown, false), []); // not again
});

test('fresh start (empty backlog) still toasts the first real issue', () => {
  const shown = new Set<string>();
  // Seed pass over an empty list — nothing to suppress.
  assert.deepEqual(selectIssuesToToast([], noBlockers, shown, true), []);
  const issue = createAppIssue({ dedupeKey: 'renderer:first', source: 'renderer', severity: 'error', title: 'X', message: 'x' });
  assert.deepEqual(selectIssuesToToast([issue], noBlockers, shown, false).map((i) => i.dedupeKey), ['renderer:first']);
});

test('seed pass suppresses the backlog even for blocker-deferred issues', () => {
  // A connectivity-dependent issue would normally toast once the gateway is
  // back; if it was in the reload backlog it must still be treated as surfaced.
  const issue = createAppIssue({ dedupeKey: 'socket:old', source: 'socket', severity: 'error', title: 'S', message: 's' });
  const shown = new Set<string>();
  selectIssuesToToast([issue], { ...noBlockers, gatewayReachable: false }, shown, true);
  assert.equal(shown.has('socket:old'), true);
  // Gateway recovers — still no toast, because it was part of the backlog.
  assert.deepEqual(selectIssuesToToast([issue], noBlockers, shown, false), []);
});

test('notification copy catalog provides typed English defaults', () => {
  assert.equal(notificationCopy.updates.available('0.2.0'), 'Cairnly 0.2.0 available');
  assert.equal(notificationCopy.updates.restartConfirmTitle, 'Restart to update?');
  assert.equal(notificationCopy.updates.restartConfirmMessage, 'Cairnly will restart to finish installing the update.');
  assert.equal(notificationCopy.updates.appUpdatedTitle, 'Your app was updated');
  assert.equal(notificationCopy.updates.appUpdatedDescription('0.2.0'), 'Cairnly 0.2.0 is ready.');
  assert.equal(notificationCopy.network.disconnectedTitle, 'Cairnly hosted services are not reachable');
  assert.equal(notificationCopy.network.disconnectedMessage, 'Check your network connection and make sure Cairnly is allowed through your firewall.');
  assert.equal(notificationCopy.network.waiting, 'Checking Cairnly services...');
  assert.equal(notificationCopy.runtime.rebuildConfirmTitle, 'Rebuild the local database?');
  assert.equal(notificationCopy.query.refreshFailed('offline'), 'Failed to refresh: offline');
  assert.equal(notificationCopy.git.switchedBranch('main'), 'Switched to main');
});
