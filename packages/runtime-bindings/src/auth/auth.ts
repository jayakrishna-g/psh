/**
 * AuthManager — login completion via runtime signal, with polling as a safety net.
 *
 * Phase 6: replaced the always-on poll loop (60 × 1s = up to 60 seconds of
 * /api/auth/whoami requests) with an optional caller-supplied signal that
 * resolves when the runtime BFF receives the OIDC callback. Callers that
 * already have a WebSocket connection to the runtime should pass an
 * `authLoginSignal` Promise that resolves on the runtime's `auth:login` event.
 *
 * If no signal is supplied — or the signal rejects — we fall back to the
 * legacy polling loop. Keeping it around is a safety net so a momentarily
 * disconnected WebSocket doesn't break login.
 */
import { fetchLoginUrl, fetchWhoami, isRuntimeError, logoutUser } from '../runtime-api/api.js';
import type { AuthUser } from '../core/types.js';

/**
 * Inspect a 401-from-/whoami error for the runtime's structured callback-error
 * detail. The runtime stashes the most recent OAuth callback failure
 * (token-exchange 4xx, missing handle, etc.) and surfaces it via /whoami so
 * the polling loop can short-circuit instead of waiting the full timeout.
 *
 * Shape (when present):
 * `details: { code: 'callback_failed', kind, message, reason?, at }`.
 */
function extractCallbackError(
  err: unknown,
): { kind: string; message: string; reason: string | null } | null {
  if (!isRuntimeError(err) || err.status !== 401) return null;
  const details = err.details as {
    code?: unknown;
    kind?: unknown;
    message?: unknown;
    reason?: unknown;
  } | undefined;
  if (!details || details.code !== 'callback_failed') return null;
  const kind = typeof details.kind === 'string' ? details.kind : 'unknown';
  const message = typeof details.message === 'string' ? details.message : err.message;
  const reason = typeof details.reason === 'string' ? details.reason : null;
  return { kind, message, reason };
}

// 5-minute polling budget. Slow corporate OAuth flows (SSO IdP redirects,
// MFA prompts on a separate device) routinely exceed the previous 60s
// timeout. Users see "Cancel sign-in" they can click to abort; if they
// don't, we wait a full 5 minutes before declaring failure so a slow
// browser flow is not misclassified as broken.
const LOGIN_POLL_MAX_ATTEMPTS = 600;
const LOGIN_POLL_INTERVAL_MS = 500;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Sleep for `ms`, returning early if `signal` is aborted.
 *
 * @returns `true` if we woke up because of abort, `false` if the timer ran to completion.
 */
function delayCancellable(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (!signal) return delay(ms).then(() => false);
  if (signal.aborted) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(false);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export type LoginResult =
  | { status: 'already_authenticated'; user: AuthUser }
  | { status: 'authenticated'; user: AuthUser; authUrl: string }
  | { status: 'timeout'; authUrl: string };

export type LoginStartResult =
  | { status: 'already_authenticated'; user: AuthUser }
  | { status: 'browser_required'; authUrl: string };

export type LoginPollResult =
  | { status: 'authenticated'; user: AuthUser }
  | { status: 'timeout' }
  | { status: 'cancelled' }
  /** Runtime reported a callback failure — e.g. token-exchange 4xx. Short-circuits polling. */
  | { status: 'callback_failed'; message: string; kind: string; reason: string | null };

export type LogFn = (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void;

const noopLog: LogFn = () => {};

/**
 * Options for AuthManager.login / waitForAuthentication.
 *
 * `authLoginSignal` is the new (Phase 6) primary path: a Promise the caller
 * resolves when the runtime emits an `auth:login` event over its WebSocket.
 * When set, AuthManager awaits it and confirms via a single fetchWhoami call,
 * skipping the 60s polling loop entirely.
 */
export interface LoginOptions {
  authLoginSignal?: Promise<void>;
  /** Maximum total wait (ms). Defaults to the 5-min polling budget. */
  timeoutMs?: number;
  /**
   * Cancellation signal — when aborted, the polling loop returns
   * `{ status: 'cancelled' }` immediately instead of waiting for the next
   * tick or timeout. Used by:
   *   • Logout-during-login: the caller aborts so a logout request never
   *     deadlocks behind the OAuth wait.
   *   • Cancel sign-in button: the renderer requests abort.
   */
  cancelSignal?: AbortSignal;
}

export class AuthManager {
  private readonly log: LogFn;

  constructor(log: LogFn = noopLog) {
    this.log = log;
  }

  async beginLogin(runtimeUrl: string): Promise<LoginStartResult> {
    this.log('info', 'Starting login flow...');
    let existingUser: AuthUser | null = null;
    try {
      existingUser = await fetchWhoami(runtimeUrl);
    } catch (err) {
      // A previous OAuth callback failure is useful while polling that attempt,
      // but it must not prevent a fresh retry from fetching a new login URL.
      const callbackErr = extractCallbackError(err);
      if (!callbackErr) {
        this.log(
          'warn',
          `Existing auth check failed while starting login; continuing to login URL: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (existingUser) {
      return { status: 'already_authenticated', user: existingUser };
    }

    const authUrl = await fetchLoginUrl(runtimeUrl);
    return { status: 'browser_required', authUrl };
  }

  /**
   * Wait for login to complete.
   *
   * Phase 6 primary path: if `options.authLoginSignal` is provided, race it
   * against a timeout. When the signal resolves, do ONE fetchWhoami to confirm
   * — total latency is sub-second instead of up to a minute.
   *
   * Fallback path (no signal supplied, or signal rejects): the legacy
   * 60×1s polling loop. Kept as a safety net for runtimes without a
   * WebSocket channel and for transient disconnect cases.
   */
  async waitForAuthentication(
    runtimeUrl: string,
    options: LoginOptions = {},
  ): Promise<LoginPollResult> {
    const timeoutMs = options.timeoutMs ?? LOGIN_POLL_MAX_ATTEMPTS * LOGIN_POLL_INTERVAL_MS;

    if (options.authLoginSignal) {
      const signalRace = await this._waitForSignal(options.authLoginSignal, timeoutMs);
      if (signalRace.status === 'signal') {
        const user = await fetchWhoami(runtimeUrl);
        if (user) {
          return { status: 'authenticated', user };
        }
        // Edge case: runtime emitted the event but whoami says we're still
        // unauthenticated (network race or token persistence delay). Fall
        // through to a brief polling backoff instead of failing immediately.
        this.log(
          'warn',
          'auth:login signal received but whoami returned no user yet; backing off to polling',
        );
      } else if (signalRace.status === 'rejected') {
        this.log(
          'warn',
          `auth:login signal rejected: ${signalRace.error}; falling back to polling`,
        );
      } else {
        // signal timeout — still try polling for a few attempts.
        this.log('warn', 'auth:login signal timed out; falling back to polling');
      }
    }

    return this._pollWhoami(runtimeUrl, timeoutMs, options.cancelSignal);
  }

  private async _waitForSignal(
    signal: Promise<void>,
    timeoutMs: number,
  ): Promise<
    | { status: 'signal' }
    | { status: 'rejected'; error: string }
    | { status: 'timeout' }
  > {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    try {
      const result = await Promise.race([
        signal.then(() => 'signal' as const).catch((err) => ({
          rejected: true as const,
          error: err instanceof Error ? err.message : String(err),
        })),
        timeoutPromise,
      ]);
      if (result === 'signal') {
        return { status: 'signal' };
      }
      if (result === 'timeout') {
        return { status: 'timeout' };
      }
      return { status: 'rejected', error: result.error };
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private async _pollWhoami(
    runtimeUrl: string,
    totalTimeoutMs: number,
    cancelSignal?: AbortSignal,
  ): Promise<LoginPollResult> {
    const maxAttempts = Math.max(1, Math.ceil(totalTimeoutMs / LOGIN_POLL_INTERVAL_MS));
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (cancelSignal?.aborted) return { status: 'cancelled' };
      try {
        const authenticatedUser = await fetchWhoami(runtimeUrl);
        if (authenticatedUser) {
          return { status: 'authenticated', user: authenticatedUser };
        }
        // null from fetchWhoami means "401 with no structured callback hint"
        // — keep polling.
      } catch (err) {
        // Short-circuit when the runtime tells us the OAuth callback failed.
        // Without this we'd wait the full polling budget for a state we
        // already know is broken (token-exchange 4xx, missing handle, etc.).
        const callbackErr = extractCallbackError(err);
        if (callbackErr) {
          return {
            status: 'callback_failed',
            message: callbackErr.message,
            kind: callbackErr.kind,
            reason: callbackErr.reason,
          };
        }
        this.log(
          'warn',
          `Login poll attempt ${attempt + 1} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // Cancellable sleep — abort wakes us up immediately rather than waiting
      // for the next polling tick. Means a logout-during-login or a Cancel
      // sign-in click responds within ~10 ms instead of up to 500 ms.
      const cancelled = await delayCancellable(LOGIN_POLL_INTERVAL_MS, cancelSignal);
      if (cancelled) return { status: 'cancelled' };
    }
    return { status: 'timeout' };
  }

  async login(runtimeUrl: string, options: LoginOptions = {}): Promise<LoginResult> {
    const start = await this.beginLogin(runtimeUrl);
    if (start.status === 'already_authenticated') {
      return start;
    }

    const completion = await this.waitForAuthentication(runtimeUrl, options);
    if (completion.status === 'authenticated') {
      return { status: 'authenticated', user: completion.user, authUrl: start.authUrl };
    }

    return { status: 'timeout', authUrl: start.authUrl };
  }

  async logout(runtimeUrl: string): Promise<void> {
    await logoutUser(runtimeUrl);
  }
}
