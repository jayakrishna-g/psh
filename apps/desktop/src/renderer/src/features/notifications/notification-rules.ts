import type { AppIssue, AppIssueGlobalBlockerKind } from '@shared/app-issues';
import { isBlockingIssue } from '@shared/app-issues';
export const DEFAULT_NOTIFICATION_POSITION = 'bottom-right';
export const NETWORK_STATUS_TOAST_ID = 'desktop:network-status';

export type NotificationBlockers = {
  gatewayReachable: boolean;
  updateRequired: boolean;
  runtimeErrorVisible: boolean;
  /** Signed-in shells recover a failed local machine without blocking other Spaces. */
  localRuntimeIssuesInline?: boolean;
};

export function hasFullScreenIssueBlocker(blockers: NotificationBlockers): boolean {
  return blockers.updateRequired || blockers.runtimeErrorVisible;
}

export function isDiagnosticOnlyIssue(issue: AppIssue): boolean {
  if (issue.presentation?.surface === 'diagnostic') return true;
  const details = issue.details;
  return Boolean(
    details
    && typeof details === 'object'
    && 'diagnosticOnly' in details
    && (details as { diagnosticOnly?: unknown }).diagnosticOnly === true,
  );
}

export function isConnectivityDependentIssue(issue: AppIssue): boolean {
  return (
    issue.source === 'network' ||
    issue.source === 'socket' ||
    issue.source === 'mcp' ||
    issue.source === 'update'
  );
}

export function isChatScopedIssue(issue: AppIssue): boolean {
  if (issue.presentation?.surface === 'chat') return true;
  if (issue.dedupeKey?.startsWith('chat:')) return true;
  const details = issue.details;
  return Boolean(
    details
    && typeof details === 'object'
    && 'chatId' in details
    && typeof (details as { chatId?: unknown }).chatId === 'string'
  );
}

export function isQuietRuntimeIssue(issue: AppIssue): boolean {
  return (
    issue.source === 'runtime'
    && issue.presentation?.surface !== 'toast'
    && issue.presentation?.surface !== 'global_blocker'
    && !isBlockingIssue(issue)
  );
}

export function isDiagnosticSource(issue: AppIssue): boolean {
  return issue.source === 'socket' || issue.source === 'mcp';
}

export function shouldShowIssueAsToast(issue: AppIssue, blockers: NotificationBlockers): boolean {
  if (isDiagnosticOnlyIssue(issue)) return false;
  if (isChatScopedIssue(issue)) return false;
  if (issue.presentation?.surface === 'space') return false;
  if (isDiagnosticSource(issue)) return false;
  if (issue.presentation?.surface === 'global_blocker') return false;
  if (isQuietRuntimeIssue(issue)) return false;
  if (isBlockingIssue(issue)) return false;
  if (hasFullScreenIssueBlocker(blockers)) return false;
  if (isConnectivityDependentIssue(issue) && !blockers.gatewayReachable) return false;
  if (issue.source === 'update' && blockers.updateRequired) return false;
  return true;
}

export function globalBlockerKindForIssue(issue: AppIssue): AppIssueGlobalBlockerKind | null {
  return issue.presentation?.surface === 'global_blocker' ? issue.presentation.kind : null;
}

export function isLocalRuntimeBlockingIssue(issue: AppIssue): boolean {
  const kind = globalBlockerKindForIssue(issue);
  return kind === 'runtime_start_failed' || kind === 'runtime_unrecoverable';
}

/** Stable per-issue identity for toast dedup (dedupeKey if present, else id). */
export function issueToastKey(issue: AppIssue): string {
  return issue.dedupeKey ?? issue.id;
}

/**
 * Decide which issues to surface as toasts, recording surfaced keys in `shown`.
 *
 * The issue list lives in the main process, which outlives the renderer, so a
 * renderer reload replays the whole backlog. On the FIRST pass after hydration
 * (`isSeedPass`) we therefore toast nothing and just mark every existing issue
 * as already-surfaced — still-active issues remain in the persistent banner.
 * Subsequent passes toast only issues whose key hasn't been surfaced yet (and
 * that the blocker rules allow), so genuinely new issues still notify exactly
 * once. `shown` is mutated in place.
 */
export function selectIssuesToToast(
  issues: AppIssue[],
  blockers: NotificationBlockers,
  shown: Set<string>,
  isSeedPass: boolean,
): AppIssue[] {
  if (isSeedPass) {
    for (const issue of issues) shown.add(issueToastKey(issue));
    return [];
  }
  const toToast: AppIssue[] = [];
  for (const issue of issues) {
    if (!shouldShowIssueAsToast(issue, blockers)) continue;
    const key = issueToastKey(issue);
    if (shown.has(key)) continue;
    shown.add(key);
    toToast.push(issue);
  }
  return toToast;
}

export function shouldShowBlockingIssueBanner(issue: AppIssue, blockers: NotificationBlockers): boolean {
  if (isDiagnosticOnlyIssue(issue)) return false;
  if (isChatScopedIssue(issue)) return false;
  if (!globalBlockerKindForIssue(issue)) return false;
  if (blockers.localRuntimeIssuesInline && isLocalRuntimeBlockingIssue(issue)) return false;
  if (blockers.updateRequired) return false;
  // A structured runtime blocker contains the recovery actions for the same
  // runtime error. Let it replace the generic runtime-error overlay.
  if (blockers.runtimeErrorVisible && issue.source !== 'runtime') return false;
  if (isConnectivityDependentIssue(issue) && !blockers.gatewayReachable) return false;
  if (issue.source === 'update' && blockers.updateRequired) return false;
  return true;
}
