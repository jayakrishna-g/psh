/**
 * AuthController — wraps `AuthManager` and publishes login lifecycle on the EventBus.
 *
 * Composes the existing `AuthManager` (no rewrite) with bus publication so
 * subscribers in the desktop main process (or any client that needs auth
 * coordination) can react to login state changes uniformly.
 *
 * **Scope:** this is a thin façade. Long-running OAuth-callback orchestration
 * (opening an external browser, polling) lives in the consumer that calls
 * `beginLogin()` then `waitForAuthentication()` — typically the desktop main
 * process. The controller's job is to publish the right events around those
 * calls.
 */

import { AuthManager, type LoginPollResult, type LoginStartResult } from '../auth/auth.js';
import { fetchWhoami } from '../runtime-api/api.js';
import type { AuthUser } from '../core/types.js';
import type { EventBus, CoreBusEvent } from '../wire/bus.js';

export type AuthControllerOptions = {
  /** Existing AuthManager to delegate to. If omitted, constructs a default. */
  authManager?: AuthManager;
  /** Event bus to publish auth lifecycle on; any bus whose events include CoreBusEvent. */
  bus: Pick<EventBus<CoreBusEvent>, 'publish'>;
  /** Optional logger. */
  log?: (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void;
};

export type AuthState =
  | { status: 'unknown' }
  | { status: 'logged_out' }
  | { status: 'logging_in' }
  | { status: 'logged_in'; user: AuthUser };

function authUserToBusUser(user: AuthUser): {
  id: string;
  username?: string;
  email?: string;
} {
  return {
    id: user.id ?? user.open_id ?? '',
    username: user.username ?? user.name ?? undefined,
    email: user.email ?? undefined,
  };
}

export class AuthController {
  private readonly authManager: AuthManager;
  private readonly bus: Pick<EventBus<CoreBusEvent>, 'publish'>;
  private readonly log: (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void;
  private _state: AuthState = { status: 'unknown' };

  constructor(opts: AuthControllerOptions) {
    this.authManager = opts.authManager ?? new AuthManager();
    this.bus = opts.bus;
    this.log = opts.log ?? (() => {});
  }

  get state(): AuthState {
    return this._state;
  }

  /**
   * Probe the runtime for an existing authenticated session.
   * Publishes `auth.logged_in` if found, `auth.logged_out` otherwise.
   * Used at app startup to hydrate UI without forcing the user to re-login.
   */
  async hydrate(runtimeUrl: string): Promise<AuthState> {
    try {
      const user = await fetchWhoami(runtimeUrl);
      if (user) {
        this._state = { status: 'logged_in', user };
        this.publish({ type: 'auth.logged_in', user: authUserToBusUser(user) });
        return this._state;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log('warn', `Auth hydrate failed: ${message}`);
      this._state = { status: 'logged_out' };
      this.publish({ type: 'auth.error', reason: message });
      return this._state;
    }
    this._state = { status: 'logged_out' };
    this.publish({ type: 'auth.logged_out' });
    return this._state;
  }

  /**
   * Begin a login flow. If the runtime already has a session, publishes
   * `auth.logged_in` and returns immediately. Otherwise publishes
   * `auth.login_started` and returns the auth URL the consumer should
   * open in an external browser. The consumer must then call
   * `waitForLogin()` to poll for completion.
   */
  async beginLogin(runtimeUrl: string): Promise<LoginStartResult> {
    this._state = { status: 'logging_in' };
    let result: LoginStartResult;
    try {
      result = await this.authManager.beginLogin(runtimeUrl);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log('error', `Login start failed: ${message}`);
      this._state = { status: 'logged_out' };
      this.publish({ type: 'auth.error', reason: message });
      throw err;
    }

    if (result.status === 'already_authenticated') {
      this._state = { status: 'logged_in', user: result.user };
      this.publish({ type: 'auth.logged_in', user: authUserToBusUser(result.user) });
      return result;
    }
    this.publish({ type: 'auth.login_started' });
    return result;
  }

  /**
   * Poll for login completion. Should be called after `beginLogin()`
   * returns `browser_required`. Publishes `auth.logged_in` on success
   * or `auth.error` on timeout.
   */
  async waitForLogin(runtimeUrl: string): Promise<LoginPollResult> {
    let result: LoginPollResult;
    try {
      result = await this.authManager.waitForAuthentication(runtimeUrl);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log('error', `Login poll failed: ${message}`);
      this._state = { status: 'logged_out' };
      this.publish({ type: 'auth.error', reason: message });
      throw err;
    }

    if (result.status === 'authenticated') {
      this._state = { status: 'logged_in', user: result.user };
      this.publish({ type: 'auth.logged_in', user: authUserToBusUser(result.user) });
    } else {
      this._state = { status: 'logged_out' };
      this.publish({ type: 'auth.error', reason: 'Login poll timed out' });
    }
    return result;
  }

  /**
   * Logout the current user. Publishes `auth.logged_out` regardless of
   * the runtime call's success — local UI state should always reflect
   * "logged out" after logout() returns.
   */
  async logout(runtimeUrl: string): Promise<void> {
    try {
      await this.authManager.logout(runtimeUrl);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log('warn', `Runtime logout call failed (continuing): ${message}`);
    }
    this._state = { status: 'logged_out' };
    this.publish({ type: 'auth.logged_out' });
  }

  // -----------------------------------------------------------------
  // Internal
  // -----------------------------------------------------------------

  private publish(event: CoreBusEvent): void {
    this.bus.publish(event);
  }
}
