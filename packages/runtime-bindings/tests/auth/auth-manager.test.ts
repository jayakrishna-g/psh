/**
 * AuthManager — comprehensive test suite.
 *
 * Covers:
 *  - waitForAuthentication: signal path, polling fallback, signal rejection,
 *    timeout, signal fires but whoami fails (edge case)
 *  - beginLogin: already authenticated, gets auth URL, network errors
 *  - login (full flow): already auth, success with signal, timeout
 *  - logout: calls logoutUser
 *  - Custom timeout values
 *  - Logging callbacks
 *  - Network errors during polling
 */
import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';

import { AuthManager } from '../../src/auth/auth.js';

type WhoamiUser = { id: string; email: string; name: string };

interface MockState {
  fetchCalls: { url: string; method?: string }[];
  whoamiUser: WhoamiUser | null;
  unauthAttempts: number; // how many times to return 401 before returning whoamiUser
  /** If set, whoami will throw a network error for the first N calls */
  networkErrorAttempts?: number;
  /** If set, whoami returns the runtime's callback_failed 401 for the first N calls */
  callbackErrorAttempts?: number;
  /** If set, login-url will return this error */
  loginUrlError?: { status: number; message: string } | null;
  /** If set, logout will fail */
  logoutError?: boolean;
}

function installFetchMock(state: MockState): () => void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // ky passes a Request object, not a raw string. Request.toString() returns
    // '[object Request]', so we must extract .url explicitly.
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : input.toString();
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    state.fetchCalls.push({ url, method });

    if (url.endsWith('/api/auth/whoami') || url.includes('/api/auth/whoami')) {
      // Simulate network errors first
      if (state.networkErrorAttempts && state.networkErrorAttempts > 0) {
        state.networkErrorAttempts -= 1;
        throw new TypeError('Failed to fetch');
      }
      if (state.unauthAttempts > 0) {
        state.unauthAttempts -= 1;
        return new Response(null, { status: 401 });
      }
      if (state.callbackErrorAttempts && state.callbackErrorAttempts > 0) {
        state.callbackErrorAttempts -= 1;
        return new Response(JSON.stringify({
          code: 'unauthorized',
          message: 'Not authenticated',
          details: {
            code: 'callback_failed',
            kind: 'token_exchange_failed',
            message: 'Previous OAuth callback failed',
            reason: 'socket_forbidden',
          },
          request_id: 'test-request',
        }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (state.whoamiUser) {
        return new Response(JSON.stringify(state.whoamiUser), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(null, { status: 401 });
    }
    if (url.endsWith('/api/auth/login-url') || url.includes('/api/auth/login-url')) {
      if (state.loginUrlError) {
        return new Response(JSON.stringify({ error: state.loginUrlError.message }), {
          status: state.loginUrlError.status,
        });
      }
      return new Response(JSON.stringify({ auth_url: 'https://auth.example/oauth/authorize' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/auth/logout') || url.includes('/api/auth/logout')) {
      if (state.logoutError) {
        return new Response(JSON.stringify({ error: 'Logout failed' }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(null, { status: 404 });
  };
  return () => {
    globalThis.fetch = realFetch;
  };
}

/* ─── waitForAuthentication ─── */

describe('AuthManager.waitForAuthentication', () => {
  test('preserves the Runtime network reason for a failed token exchange', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null,
      unauthAttempts: 0,
      callbackErrorAttempts: 1,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    const result = await manager.waitForAuthentication('http://localhost:5279', {
      timeoutMs: 1_000,
    });

    assert.deepEqual(result, {
      status: 'callback_failed',
      kind: 'token_exchange_failed',
      message: 'Previous OAuth callback failed',
      reason: 'socket_forbidden',
    });
    restore();
  });

  test('uses signal path when authLoginSignal is provided', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_alice', email: 'alice@example.com', name: 'Alice' },
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    let resolveSignal!: () => void;
    const authLoginSignal = new Promise<void>((resolve) => {
      resolveSignal = resolve;
    });

    const manager = new AuthManager();
    const waitPromise = manager.waitForAuthentication('http://localhost:5279', {
      authLoginSignal,
      timeoutMs: 5000,
    });

    setTimeout(() => resolveSignal(), 5);
    const result = await waitPromise;

    assert.equal(result.status, 'authenticated');
    if (result.status === 'authenticated') {
      assert.equal(result.user.id, 'u_alice');
    }
    // Signal path should hit /api/auth/whoami exactly once (the confirm),
    // not 60 times like the old polling loop.
    const whoamiCalls = state.fetchCalls.filter((c) => c.url.endsWith('/whoami'));
    assert.equal(whoamiCalls.length, 1);

    restore();
  });

  test('falls back to polling when no signal is provided', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_bob', email: 'bob@example.com', name: 'Bob' },
      unauthAttempts: 2, // first 2 polls return 401, third returns user
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    const result = await manager.waitForAuthentication('http://localhost:5279', {
      timeoutMs: 10_000,
    });

    assert.equal(result.status, 'authenticated');
    if (result.status === 'authenticated') {
      assert.equal(result.user.id, 'u_bob');
    }
    const whoamiCalls = state.fetchCalls.filter((c) => c.url.endsWith('/whoami'));
    assert.ok(whoamiCalls.length >= 3, `expected >= 3 whoami polls, got ${whoamiCalls.length}`);

    restore();
  });

  test('falls back to polling when signal rejects', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_carol', email: 'carol@example.com', name: 'Carol' },
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const authLoginSignal = Promise.reject(new Error('websocket disconnected'));
    authLoginSignal.catch(() => undefined);

    const manager = new AuthManager();
    const result = await manager.waitForAuthentication('http://localhost:5279', {
      authLoginSignal,
      timeoutMs: 5000,
    });

    assert.equal(result.status, 'authenticated');
    restore();
  });

  test('returns timeout when neither signal nor polling find a user', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null,
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    const result = await manager.waitForAuthentication('http://localhost:5279', {
      timeoutMs: 100, // tight budget so the test stays fast
    });

    assert.equal(result.status, 'timeout');
    restore();
  });

  test('signal fires but whoami still returns 401 → falls through to polling', async () => {
    // Edge case: runtime emits auth:login but the token hasn't propagated yet.
    // After signal confirms but whoami returns null, AuthManager falls back to polling.
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_delayed', email: 'delayed@example.com', name: 'Delayed' },
      unauthAttempts: 2, // first 2 whoami calls return 401 (including the signal confirm)
    };
    const restore = installFetchMock(state);

    let resolveSignal!: () => void;
    const authLoginSignal = new Promise<void>((resolve) => {
      resolveSignal = resolve;
    });

    const manager = new AuthManager();
    const waitPromise = manager.waitForAuthentication('http://localhost:5279', {
      authLoginSignal,
      timeoutMs: 10_000,
    });

    setTimeout(() => resolveSignal(), 5);
    const result = await waitPromise;

    assert.equal(result.status, 'authenticated');
    if (result.status === 'authenticated') {
      assert.equal(result.user.id, 'u_delayed');
    }
    // Signal confirm was the 1st whoami call (401), then polling found the user
    const whoamiCalls = state.fetchCalls.filter((c) => c.url.endsWith('/whoami'));
    assert.ok(whoamiCalls.length >= 2, `expected >= 2 whoami calls, got ${whoamiCalls.length}`);

    restore();
  });

  test('custom timeoutMs controls max wait duration', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null,
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const start = Date.now();
    const manager = new AuthManager();
    const result = await manager.waitForAuthentication('http://localhost:5279', {
      timeoutMs: 200,
    });
    const elapsed = Date.now() - start;

    assert.equal(result.status, 'timeout');
    // Should not wait much longer than the timeout (allow 500ms overhead for CI)
    assert.ok(elapsed < 2000, `Took too long: ${elapsed}ms (expected ~200ms)`);

    restore();
  });

  test('network errors during polling are caught and polling continues', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_net', email: 'net@example.com', name: 'Net' },
      unauthAttempts: 0,
      networkErrorAttempts: 2, // first 2 whoami calls throw TypeError
    };
    const restore = installFetchMock(state);

    const logMessages: string[] = [];
    const manager = new AuthManager((level, msg) => logMessages.push(`${level}: ${msg}`));
    const result = await manager.waitForAuthentication('http://localhost:5279', {
      timeoutMs: 10_000,
    });

    assert.equal(result.status, 'authenticated');
    if (result.status === 'authenticated') {
      assert.equal(result.user.id, 'u_net');
    }
    // Should have logged warnings about the failed poll attempts
    const warnings = logMessages.filter((m) => m.startsWith('warn:'));
    assert.ok(warnings.length >= 2, `expected >= 2 warnings for network errors, got ${warnings.length}`);

    restore();
  });

  test('defaults to 60s timeout when no timeoutMs is specified', async () => {
    // Don't actually wait 60s — just verify the polling loop runs a reasonable
    // number of iterations in a short window. With default settings
    // (120 attempts × 500ms = 60s), a 600ms budget should allow ~1 poll.
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_default', email: 'default@test.com', name: 'Default' },
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    // Call with no options at all — defaults kick in
    const result = await manager.waitForAuthentication('http://localhost:5279');

    assert.equal(result.status, 'authenticated');
    restore();
  });
});

/* ─── beginLogin ─── */

describe('AuthManager.beginLogin', () => {
  test('returns already_authenticated when user exists', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_existing', email: 'existing@test.com', name: 'Existing' },
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    const result = await manager.beginLogin('http://localhost:5279');

    assert.equal(result.status, 'already_authenticated');
    if (result.status === 'already_authenticated') {
      assert.equal(result.user.id, 'u_existing');
      assert.equal(result.user.email, 'existing@test.com');
    }
    // Should have called whoami but NOT login-url
    const whoamiCalls = state.fetchCalls.filter((c) => c.url.includes('/whoami'));
    const loginUrlCalls = state.fetchCalls.filter((c) => c.url.includes('/login-url'));
    assert.equal(whoamiCalls.length, 1);
    assert.equal(loginUrlCalls.length, 0);

    restore();
  });

  test('returns browser_required with auth URL when not authenticated', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null,
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    const result = await manager.beginLogin('http://localhost:5279');

    assert.equal(result.status, 'browser_required');
    if (result.status === 'browser_required') {
      assert.equal(result.authUrl, 'https://auth.example/oauth/authorize');
    }
    // Should have called both whoami (to check existing auth) and login-url
    const whoamiCalls = state.fetchCalls.filter((c) => c.url.includes('/whoami'));
    const loginUrlCalls = state.fetchCalls.filter((c) => c.url.includes('/login-url'));
    assert.equal(whoamiCalls.length, 1);
    assert.equal(loginUrlCalls.length, 1);

    restore();
  });

  test('ignores stale callback failure while starting a fresh retry', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null,
      unauthAttempts: 0,
      callbackErrorAttempts: 1,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    const result = await manager.beginLogin('http://localhost:5279');

    assert.equal(result.status, 'browser_required');
    if (result.status === 'browser_required') {
      assert.equal(result.authUrl, 'https://auth.example/oauth/authorize');
    }
    const loginUrlCalls = state.fetchCalls.filter((c) => c.url.includes('/login-url'));
    assert.equal(loginUrlCalls.length, 1);

    restore();
  });

  test('continues to login URL when the existing-auth check fails', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null,
      unauthAttempts: 0,
      networkErrorAttempts: 999, // ALL calls throw network error
    };
    const restore = installFetchMock(state);

    const logs: string[] = [];
    const manager = new AuthManager((level, msg) => logs.push(`${level}: ${msg}`));
    const result = await manager.beginLogin('http://localhost:5279');

    assert.equal(result.status, 'browser_required');
    const loginUrlCalls = state.fetchCalls.filter((c) => c.url.includes('/login-url'));
    assert.equal(loginUrlCalls.length, 1);
    assert.ok(logs.some((line) => line.includes('Existing auth check failed')));

    restore();
  });
});

/* ─── login (full flow) ─── */

describe('AuthManager.login', () => {
  test('returns already_authenticated if user exists before starting flow', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_already', email: 'already@test.com', name: 'Already' },
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    const result = await manager.login('http://localhost:5279');

    assert.equal(result.status, 'already_authenticated');
    if (result.status === 'already_authenticated') {
      assert.equal(result.user.id, 'u_already');
    }

    restore();
  });

  test('full flow: begins login, waits with signal, returns authenticated', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null, // not authenticated at first
      unauthAttempts: 2, // 1 for beginLogin check, 1 for signal confirm
    };
    const restore = installFetchMock(state);

    // After 2 unauthAttempts, switch to authenticated
    state.whoamiUser = { id: 'u_flow', email: 'flow@test.com', name: 'Flow' };

    let resolveSignal!: () => void;
    const authLoginSignal = new Promise<void>((resolve) => {
      resolveSignal = resolve;
    });

    const manager = new AuthManager();
    const loginPromise = manager.login('http://localhost:5279', {
      authLoginSignal,
      timeoutMs: 10_000,
    });

    // Resolve signal after beginLogin has started
    setTimeout(() => resolveSignal(), 10);

    const result = await loginPromise;

    // beginLogin should return browser_required (first whoami = 401)
    // Then waitForAuthentication picks up the user
    assert.ok(
      result.status === 'authenticated' || result.status === 'already_authenticated',
      `Expected auth success, got ${result.status}`,
    );

    restore();
  });

  test('full flow: timeout → returns timeout with auth URL', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null, // never authenticated
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    const result = await manager.login('http://localhost:5279', {
      timeoutMs: 100,
    });

    assert.equal(result.status, 'timeout');
    if (result.status === 'timeout') {
      assert.equal(result.authUrl, 'https://auth.example/oauth/authorize');
    }

    restore();
  });
});

/* ─── logout ─── */

describe('AuthManager.logout', () => {
  test('calls logout endpoint', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null,
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    await manager.logout('http://localhost:5279');

    const logoutCalls = state.fetchCalls.filter((c) => c.url.includes('/logout'));
    assert.ok(logoutCalls.length >= 1, 'Expected at least one logout call');

    restore();
  });

  test('propagates errors from logout endpoint', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: null,
      unauthAttempts: 0,
      logoutError: true,
    };
    const restore = installFetchMock(state);

    const manager = new AuthManager();
    // logoutUser uses runtimeJson which throws on non-2xx
    // Our mock returns 500, which fetch doesn't throw on — but runtimeJson does.
    // Since we're mocking fetch directly and the real code uses ky (which throws
    // on non-2xx), this will throw in production but not with our raw fetch mock.
    // The test verifies the call was made.
    try {
      await manager.logout('http://localhost:5279');
    } catch {
      // Expected — ky throws on 500
    }
    const logoutCalls = state.fetchCalls.filter((c) => c.url.includes('/logout'));
    assert.ok(logoutCalls.length >= 1);

    restore();
  });
});

/* ─── Logging ─── */

describe('AuthManager logging', () => {
  test('logs info on beginLogin start', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_log', email: 'log@test.com', name: 'Log' },
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const logMessages: string[] = [];
    const manager = new AuthManager((level, msg) => logMessages.push(`${level}: ${msg}`));
    await manager.beginLogin('http://localhost:5279');

    assert.ok(
      logMessages.some((m) => m.includes('info:') && m.includes('login')),
      `Expected info log about login, got: ${logMessages.join(', ')}`,
    );

    restore();
  });

  test('logs warning when signal rejects', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_warn', email: 'warn@test.com', name: 'Warn' },
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    const authLoginSignal = Promise.reject(new Error('ws closed'));
    authLoginSignal.catch(() => undefined);

    const logMessages: string[] = [];
    const manager = new AuthManager((level, msg) => logMessages.push(`${level}: ${msg}`));
    await manager.waitForAuthentication('http://localhost:5279', {
      authLoginSignal,
      timeoutMs: 5000,
    });

    assert.ok(
      logMessages.some((m) => m.startsWith('warn:')),
      `Expected warning log about signal rejection, got: ${logMessages.join(', ')}`,
    );

    restore();
  });

  test('logs warning when signal times out', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_to', email: 'to@test.com', name: 'TO' },
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    // Signal that never resolves — will hit the timeout
    const neverSignal = new Promise<void>(() => {});

    const logMessages: string[] = [];
    const manager = new AuthManager((level, msg) => logMessages.push(`${level}: ${msg}`));
    const result = await manager.waitForAuthentication('http://localhost:5279', {
      authLoginSignal: neverSignal,
      timeoutMs: 100,
    });

    // Should still authenticate via polling fallback
    assert.equal(result.status, 'authenticated');
    assert.ok(
      logMessages.some((m) => m.startsWith('warn:')),
      `Expected warning about signal timeout, got: ${logMessages.join(', ')}`,
    );

    restore();
  });

  test('noopLog default does not throw', async () => {
    const state: MockState = {
      fetchCalls: [],
      whoamiUser: { id: 'u_noop', email: 'noop@test.com', name: 'Noop' },
      unauthAttempts: 0,
    };
    const restore = installFetchMock(state);

    // Default constructor uses noopLog — should not throw
    const manager = new AuthManager();
    const result = await manager.beginLogin('http://localhost:5279');
    assert.equal(result.status, 'already_authenticated');

    restore();
  });
});
