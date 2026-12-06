import type { RuntimeError } from 'cairnly-runtime-bindings/api';
import type { AppLifecyclePhase, AuthFlowState } from '@/lib/rpc';

const AUTH_FLOW_IN_PROGRESS: ReadonlySet<AuthFlowState['status']> = new Set([
  'starting_runtime',
  'opening_browser',
  'waiting',
]);

/** Paths whose 401 means "feature not ready", not "cloud session expired". */
const SESSION_LOGOUT_EXEMPT_PATH_PREFIXES = [
  '/api/auth/whoami',
  '/api/auth/login-url',
  '/api/auth/login',
  '/api/mr-hub',
] as const;

const SESSION_INVALIDATING_CODES = new Set([
  'token_expired',
  'session_expired',
  'invalid_token',
  'authentication_required',
  'not_authenticated',
  'unauthenticated',
]);

type SessionLogoutContext = {
  authFlow: AuthFlowState;
  /** Whether a Cairnly Cloud account is connected. Only it can be disconnected. */
  hasCloudAccount: boolean;
  lifecyclePhase: AppLifecyclePhase;
};

let readSessionContext: (() => SessionLogoutContext) | null = null;
let sessionEstablishedAt: number | null = null;

export function registerSessionLogoutContext(reader: () => SessionLogoutContext): void {
  readSessionContext = reader;
}

/** Call when a Cairnly Cloud account becomes connected. */
export function markSessionEstablished(): void {
  sessionEstablishedAt = Date.now();
}

export function clearSessionEstablished(): void {
  sessionEstablishedAt = null;
}

function pathFromRuntimeUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).pathname;
  } catch {
    const slash = raw.indexOf('/', raw.indexOf('://') + 3);
    return slash >= 0 ? raw.slice(slash) : raw;
  }
}

function isLogoutExemptPath(path: string): boolean {
  return SESSION_LOGOUT_EXEMPT_PATH_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

function isWithinSessionBootstrapGrace(ms = 8_000): boolean {
  return sessionEstablishedAt != null && Date.now() - sessionEstablishedAt < ms;
}

/**
 * True when a runtime 401 may mean the Cairnly Cloud session ended. Main then
 * re-checks the cloud account and, if it is gone, disconnects only that.
 * Feature-scoped 401s (MR Hub, login probes) never trigger the check.
 */
export function isSessionInvalidatingUnauthorized(
  error: RuntimeError,
  requestUrl?: string,
): boolean {
  if (error.status !== 401) return false;
  if (error.code === 'upstream_unauthorized') return false;

  const path = pathFromRuntimeUrl(requestUrl);
  if (path && isLogoutExemptPath(path)) return false;

  if (SESSION_INVALIDATING_CODES.has(error.code)) return true;

  // Bearer middleware / core API 401 — session is actually gone.
  if (path && (path.startsWith('/api/') || path.startsWith('/llm/'))) {
    return true;
  }

  return false;
}

/**
 * Only re-check an established cloud connection — not connect/bootstrap races.
 * Without a connected cloud account there is nothing to disconnect.
 */
export function shouldTriggerSessionLogout(
  authFlow: AuthFlowState,
  hasCloudAccount: boolean,
  lifecyclePhase: AppLifecyclePhase,
): boolean {
  if (!hasCloudAccount) return false;
  if (lifecyclePhase !== 'authenticated' && lifecyclePhase !== 'runtime_ready') return false;
  if (AUTH_FLOW_IN_PROGRESS.has(authFlow.status)) return false;
  if (isWithinSessionBootstrapGrace()) return false;
  return true;
}

export function shouldTriggerSessionLogoutFromUnauthorized(
  error: RuntimeError,
  requestUrl?: string,
): boolean {
  if (!readSessionContext) return false;
  const ctx = readSessionContext();
  if (!shouldTriggerSessionLogout(ctx.authFlow, ctx.hasCloudAccount, ctx.lifecyclePhase)) {
    return false;
  }
  return isSessionInvalidatingUnauthorized(error, requestUrl);
}

export function shouldTriggerSessionLogoutFromContext(): boolean {
  if (!readSessionContext) return false;
  const ctx = readSessionContext();
  return shouldTriggerSessionLogout(ctx.authFlow, ctx.hasCloudAccount, ctx.lifecyclePhase);
}
