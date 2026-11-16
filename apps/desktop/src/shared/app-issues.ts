export type AppIssueSeverity = 'info' | 'warning' | 'error' | 'critical';

export type AppIssueSource =
  | 'desktop'
  | 'runtime'
  | 'ipc'
  | 'auth'
  | 'socket'
  | 'mcp'
  | 'update'
  | 'onboarding'
  | 'renderer'
  | 'network';

export type AppIssueActionId =
  | 'runtime.restart'
  | 'runtime.repair'
  | 'runtime.rebuildDatabase'
  | 'diagnostics.copy'
  | 'issue.dismiss'
  // Auth — emitters: `runLoginFlow` (browser-open failure), `runLogoutFlow` (partial failure)
  | 'auth.retry'
  | 'auth.forceLogout'
  | 'auth.copyUrl'
  // Last-resort safety net — emitters: DeveloperPage Diagnostics, supervisor on
  // `migration_failed_terminal`
  | 'app.reset';

export type AppIssueAction = {
  id: AppIssueActionId;
  label: string;
  /** Optional payload routed to the handler (e.g. `{ url }` for copy actions). */
  payload?: Record<string, unknown>;
};

/**
 * Outcome reported back to the renderer when a handler runs.
 * `dismissIssue: true` lets the renderer collapse the banner without an extra round-trip.
 */
export type AppIssueActionResult =
  | { ok: true; dismissIssue?: boolean; message?: string }
  | { ok: false; error: string };

export type AppIssueGlobalBlockerKind =
  | 'runtime_start_failed'
  | 'runtime_unrecoverable'
  | 'compatibility_blocker';

export type AppIssuePresentation =
  | { surface: 'diagnostic' }
  | { surface: 'toast' }
  | { surface: 'chat'; chatId: string }
  /** Recovery belongs to the machine's Space notice; retain diagnostics in Issues. */
  | { surface: 'space'; hostId: string }
  | { surface: 'global_blocker'; kind: AppIssueGlobalBlockerKind };

export type AppIssue = {
  id: string;
  dedupeKey?: string | null;
  source: AppIssueSource;
  severity: AppIssueSeverity;
  title: string;
  message: string;
  details?: unknown;
  requestId?: string | null;
  retryable: boolean;
  createdAt: string;
  actions: AppIssueAction[];
  presentation?: AppIssuePresentation;
};

export type AppIssueInput = {
  id?: string;
  dedupeKey?: string;
  source: AppIssueSource;
  severity?: AppIssueSeverity;
  title?: string;
  message: string;
  details?: unknown;
  requestId?: string | null;
  retryable?: boolean;
  createdAt?: string;
  actions?: AppIssueAction[];
  presentation?: AppIssuePresentation;
};

export type AppIssueEvent =
  | { type: 'added'; issue: AppIssue }
  | { type: 'dismissed'; id: string }
  | { type: 'cleared' };

let issueCounter = 0;

export function createIssueId(prefix = 'issue'): string {
  issueCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${issueCounter.toString(36)}`;
}

export function createAppIssue(input: AppIssueInput): AppIssue {
  const dedupeKey = input.dedupeKey?.trim() || null;
  return {
    id: input.id ?? dedupeKey ?? createIssueId(input.source),
    dedupeKey: dedupeKey ?? input.id ?? null,
    source: input.source,
    severity: input.severity ?? 'error',
    title: input.title ?? defaultIssueTitle(input.source),
    message: input.message,
    details: input.details,
    requestId: input.requestId ?? null,
    retryable: input.retryable ?? false,
    createdAt: input.createdAt ?? new Date().toISOString(),
    actions: input.actions ?? [],
    presentation: input.presentation,
  };
}

export function defaultIssueTitle(source: AppIssueSource): string {
  switch (source) {
    case 'desktop':
      return 'Desktop issue';
    case 'runtime':
      return 'Runtime issue';
    case 'ipc':
      return 'Desktop action failed';
    case 'auth':
      return 'Sign-in issue';
    case 'socket':
      return 'Connection issue';
    case 'mcp':
      return 'Tool server issue';
    case 'update':
      return 'Update issue';
    case 'onboarding':
      return 'Setup issue';
    case 'renderer':
      return 'Interface issue';
    case 'network':
      return 'Network issue';
  }
}

export function isBlockingIssue(issue: AppIssue): boolean {
  return issue.severity === 'critical';
}
