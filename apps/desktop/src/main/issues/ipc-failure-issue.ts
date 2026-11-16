import type { AppIssueInput } from '../../shared/app-issues.js';
import { IPC } from '../../shared/channels.js';
import { normalizeIssue } from './issue-normalizer.js';

/**
 * Channels the renderer calls on its own to keep visible state fresh (polls,
 * probes, refreshes), not because the user asked for something. When one
 * fails, the view showing that data reports it in place (the composer's Git
 * bar, the Space connection state, the Developer and Runtime pages), so the
 * failure is kept for Diagnostics instead of raising a toast about an action
 * the user never took.
 *
 * Add a channel only when nothing the user did started the call.
 */
const BACKGROUND_READ_CHANNELS: ReadonlySet<string> = new Set([
  IPC.gitStatus,
  IPC.gitlabStatus,
  IPC.refreshWorkspaceGitStates,
  IPC.refreshWorkspaceGitIdentities,
  IPC.checkRemoteHostHealth,
  IPC.getRuntimeHealth,
  IPC.getSshTunnelInfo,
  IPC.runtimeHostOverview,
]);

export function isBackgroundReadChannel(channel: string): boolean {
  return BACKGROUND_READ_CHANNELS.has(channel);
}

/** The issue recorded when an IPC handler throws. */
export function ipcFailureIssue(channel: string, error: unknown, args: unknown[]): AppIssueInput {
  const background = isBackgroundReadChannel(channel);
  return normalizeIssue(error, {
    dedupeKey: `ipc:${channel}`,
    source: 'ipc',
    title: background ? 'Background refresh failed' : 'Desktop action failed',
    retryable: true,
    details: { channel, args: safeArgs(args) },
    ...(background ? { presentation: { surface: 'diagnostic' as const } } : {}),
  });
}

function safeArgs(args: unknown[]): unknown[] {
  return args.map((arg) => {
    if (arg == null) return arg;
    if (typeof arg === 'string' || typeof arg === 'number' || typeof arg === 'boolean') return arg;
    try {
      return JSON.parse(JSON.stringify(arg));
    } catch {
      return '[unserializable]';
    }
  });
}
