import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isAuthFlowActive,
  isNetworkError,
  loginAvailability,
  loginFlowErrorMessage,
  shouldForceFreshLogin,
} from '../src/renderer/src/features/auth/login-state.ts';
import { connectivityState } from '../src/renderer/src/features/connectivity/connectivity-state.ts';
import type { DesktopConnectivityStatus } from '../src/shared/connectivity.ts';
import {
  authCallbackFailureMessage,
  isAuthConnectivityFailureReason,
} from '../src/shared/auth-failure.ts';

test('login flow active states are limited to real host-owned in-flight work', () => {
  assert.equal(isAuthFlowActive('starting_runtime'), true);
  assert.equal(isAuthFlowActive('opening_browser'), true);
  assert.equal(isAuthFlowActive('waiting'), true);
  assert.equal(isAuthFlowActive('timeout'), false);
  assert.equal(isAuthFlowActive('error'), false);
  assert.equal(isAuthFlowActive('idle'), false);
});

test('login timeout and error states surface retryable messages instead of spinning', () => {
  assert.equal(loginFlowErrorMessage({ status: 'timeout', message: 'Sign-in timed out.' }), 'Sign-in timed out.');
  assert.equal(loginFlowErrorMessage({ status: 'error', message: 'openExternal failed' }), 'openExternal failed');
  assert.equal(loginFlowErrorMessage({ status: 'waiting', message: 'Waiting...' }), null);
  assert.equal(loginFlowErrorMessage({ status: 'idle', message: null }), null);
});

test('login network errors are recognized for service-reachability copy', () => {
  assert.equal(isNetworkError('fetch failed'), true);
  assert.equal(isNetworkError('connect ECONNREFUSED 10.0.0.1'), true);
  assert.equal(isNetworkError('OAuth window was closed'), false);
});

test('token exchange network failures get actionable copy without mislabeling semantic errors', () => {
  assert.equal(isAuthConnectivityFailureReason('socket_forbidden'), true);
  assert.equal(isAuthConnectivityFailureReason(null), false);

  const networkMessage = authCallbackFailureMessage({
    kind: 'token_exchange_failed',
    message: '[WinError 10013] socket access forbidden',
    reason: 'socket_forbidden',
  });
  assert.match(networkMessage, /sign-in service/);
  assert.match(networkMessage, /network connection/);
  assert.equal(isNetworkError(networkMessage), true);

  const semanticMessage = authCallbackFailureMessage({
    kind: 'token_exchange_failed',
    message: '400 Bad Request',
    reason: null,
  });
  assert.equal(semanticMessage, 'The sign-in request could not be completed. Please sign in again.');
  assert.doesNotMatch(semanticMessage, /VPN|firewall|network/i);
});

test('login remains unavailable until the runtime and hosted services are reachable', () => {
  assert.equal(loginAvailability({
    runtimeReady: false,
    gatewayReachable: false,
    authFlowStatus: 'idle',
  }), 'runtime_required');
  assert.equal(loginAvailability({
    runtimeReady: true,
    gatewayReachable: false,
    authFlowStatus: 'idle',
  }), 'service_unreachable');
  assert.equal(loginAvailability({
    runtimeReady: true,
    gatewayReachable: true,
    authFlowStatus: 'idle',
  }), 'ready');
});

test('login distinguishes each derived auth connectivity state', () => {
  const base = {
    runtimeReady: true,
    gatewayReachable: false,
    authFlowStatus: 'idle' as const,
  };
  assert.equal(loginAvailability({
    ...base,
    connectivityState: 'checking',
  }), 'checking_connectivity');
  assert.equal(loginAvailability({
    ...base,
    connectivityState: 'network_offline',
  }), 'network_offline');
  assert.equal(loginAvailability({
    ...base,
    connectivityState: 'auth_unreachable',
  }), 'service_unreachable');
  assert.equal(loginAvailability({
    ...base,
    gatewayReachable: true,
    connectivityState: 'reachable',
  }), 'ready');
});

test('sign-in follows Supabase Auth health independently from gateway health', () => {
  const authReady = connectivityStatus({ authReachable: true, gatewayReachable: false });
  const authDown = connectivityStatus({ authReachable: false, gatewayReachable: true });

  assert.equal(connectivityState(authReady, false, 'auth'), 'reachable');
  assert.equal(connectivityState(authReady, false, 'gateway'), 'gateway_unreachable');
  assert.equal(loginAvailability({
    runtimeReady: true,
    gatewayReachable: false,
    connectivityState: connectivityState(authReady, false, 'auth'),
    authFlowStatus: 'idle',
  }), 'ready');
  assert.equal(loginAvailability({
    runtimeReady: true,
    gatewayReachable: true,
    connectivityState: connectivityState(authDown, true, 'auth'),
    authFlowStatus: 'idle',
  }), 'service_unreachable');
});

test('sign-in waits for the current Runtime connectivity sample', () => {
  assert.equal(connectivityState(null, true, 'auth'), 'checking');
  assert.equal(connectivityState(null, false, 'auth'), 'auth_unreachable');
});

test('Windows socket permission failures get firewall guidance instead of offline copy', () => {
  const blocked = connectivityStatus({
    internetReachable: false,
    authReachable: false,
    gatewayReachable: false,
    reasons: { internet_reachable: 'socket_forbidden' },
  });

  assert.equal(connectivityState(blocked, false, 'auth'), 'network_access_blocked');

  const authOnlyBlocked = connectivityStatus({
    internetReachable: true,
    authReachable: false,
    gatewayReachable: true,
    reasons: { auth_reachable: 'socket_forbidden' },
  });
  assert.equal(connectivityState(authOnlyBlocked, true, 'auth'), 'network_access_blocked');

  const gatewayOnlyBlocked = connectivityStatus({
    internetReachable: true,
    authReachable: true,
    gatewayReachable: false,
    reasons: { gateway_reachable: 'socket_forbidden' },
  });
  assert.equal(connectivityState(gatewayOnlyBlocked, false, 'gateway'), 'network_access_blocked');
});

test('target success wins without rewriting an independent failed sentinel', () => {
  const authReady = connectivityStatus({
    internetReachable: false,
    authReachable: true,
    gatewayReachable: false,
  });

  assert.equal(connectivityState(authReady, false, 'auth'), 'reachable');
  assert.equal(connectivityState(authReady, false, 'gateway'), 'internet_unreachable');
});

test('terminal login attempts expose a fresh retry once service connectivity returns', () => {
  assert.equal(loginAvailability({
    runtimeReady: true,
    gatewayReachable: true,
    authFlowStatus: 'timeout',
  }), 'retry');
  assert.equal(loginAvailability({
    runtimeReady: true,
    gatewayReachable: true,
    authFlowStatus: 'error',
  }), 'retry');
  assert.equal(shouldForceFreshLogin('timeout'), true);
  assert.equal(shouldForceFreshLogin('error'), true);
  assert.equal(shouldForceFreshLogin('idle'), false);
});

function connectivityStatus(overrides: Partial<DesktopConnectivityStatus['effective']>): DesktopConnectivityStatus {
  const facts = {
    networkLinkAvailable: true,
    internetReachable: true,
    authReachable: true,
    gatewayReachable: true,
    reasons: {},
    latencyMs: {},
    checkedAt: '2026-08-23T00:00:00+00:00',
    ...overrides,
  };
  return { observed: facts, effective: facts };
}
