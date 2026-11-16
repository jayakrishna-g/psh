import type {
  AppIssueAction,
  AppIssueInput,
  AppIssuePresentation,
  AppIssueSeverity,
  AppIssueSource,
} from '../../shared/app-issues.js';

type RuntimeLikeError = Error & {
  status?: number;
  code?: string;
  request_id?: string;
  requestId?: string;
  details?: unknown;
};

export type IssueNormalizeOptions = {
  id?: string;
  dedupeKey?: string;
  source: AppIssueSource;
  title?: string;
  severity?: AppIssueSeverity;
  retryable?: boolean;
  details?: Record<string, unknown>;
  actions?: AppIssueAction[];
  presentation?: AppIssuePresentation;
};

export function normalizeIssue(error: unknown, options: IssueNormalizeOptions): AppIssueInput {
  const message = messageFromUnknown(error);
  const runtime = runtimeFields(error);
  const details = compactDetails({
    ...options.details,
    ...runtime.details,
    errorName: error instanceof Error ? error.name : undefined,
    stack: error instanceof Error ? error.stack : undefined,
  });
  return {
    id: options.id,
    dedupeKey: options.dedupeKey,
    source: options.source,
    severity: options.severity ?? severityForSource(options.source),
    title: options.title,
    message,
    details,
    requestId: runtime.requestId,
    retryable: options.retryable ?? isRetryableSource(options.source),
    actions: options.actions ?? defaultActions(options.source),
    presentation: options.presentation,
  };
}

export function runtimeIssue(error: unknown, title = 'Runtime failed'): AppIssueInput {
  return normalizeIssue(error, {
    source: 'runtime',
    severity: 'critical',
    title,
    retryable: true,
    actions: runtimeActions(),
    presentation: { surface: 'global_blocker', kind: 'runtime_start_failed' },
  });
}

export function messageFromUnknown(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object') {
    const maybeMessage = (error as { message?: unknown }).message;
    if (typeof maybeMessage === 'string' && maybeMessage.trim()) return maybeMessage;
  }
  return 'An unexpected error occurred.';
}

export function runtimeActions(): AppIssueAction[] {
  return [
    { id: 'runtime.restart', label: 'Restart runtime' },
    { id: 'diagnostics.copy', label: 'Copy diagnostics' },
  ];
}

function runtimeFields(error: unknown): {
  requestId: string | null;
  details: Record<string, unknown>;
} {
  if (!error || typeof error !== 'object') return { requestId: null, details: {} };
  const runtime = error as RuntimeLikeError;
  const requestId =
    typeof runtime.request_id === 'string'
      ? runtime.request_id
      : typeof runtime.requestId === 'string'
        ? runtime.requestId
        : null;
  const details: Record<string, unknown> = {};
  if (typeof runtime.status === 'number') details.status = runtime.status;
  if (typeof runtime.code === 'string') details.code = runtime.code;
  if (runtime.details !== undefined) details.details = runtime.details;
  return { requestId, details };
}

function compactDetails(details: Record<string, unknown>): Record<string, unknown> | undefined {
  const entries = Object.entries(details).filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries);
}

function severityForSource(source: AppIssueSource): AppIssueSeverity {
  return source === 'runtime' ? 'critical' : 'error';
}

function isRetryableSource(source: AppIssueSource): boolean {
  return source === 'runtime' || source === 'network' || source === 'socket' || source === 'ipc' || source === 'desktop';
}

function defaultActions(source: AppIssueSource): AppIssueAction[] {
  if (source === 'runtime') return runtimeActions();
  return [{ id: 'issue.dismiss', label: 'Dismiss' }];
}
