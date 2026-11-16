import type { ConnectivityMessageKey } from '@/features/connectivity/connectivity-state';

export type LoginAuthFlowStatus =
  | 'idle'
  | 'starting_runtime'
  | 'opening_browser'
  | 'waiting'
  | 'authenticated'
  | 'timeout'
  | 'error';

export type LoginAuthFlow = {
  status: LoginAuthFlowStatus;
  message: string | null;
};

export type LoginAvailability =
  | 'runtime_required'
  | 'checking_connectivity'
  | 'network_offline'
  | 'network_access_blocked'
  | 'internet_unreachable'
  | 'service_unreachable'
  | 'active'
  | 'retry'
  | 'ready';

export function isAuthFlowActive(status: LoginAuthFlowStatus): boolean {
  return status === 'starting_runtime'
    || status === 'opening_browser'
    || status === 'waiting';
}

export function loginFlowErrorMessage(flow: LoginAuthFlow): string | null {
  return flow.status === 'error' || flow.status === 'timeout' ? flow.message : null;
}

export function isNetworkError(message: string): boolean {
  return /fetch|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network|socket hang up/i.test(message);
}

export function loginAvailability({
  runtimeReady,
  gatewayReachable,
  connectivityState,
  authFlowStatus,
}: {
  runtimeReady: boolean;
  gatewayReachable: boolean;
  connectivityState?: ConnectivityMessageKey | null;
  authFlowStatus: LoginAuthFlowStatus;
}): LoginAvailability {
  if (!runtimeReady) return 'runtime_required';
  if (connectivityState === 'checking') return 'checking_connectivity';
  if (connectivityState === 'network_offline') return 'network_offline';
  if (connectivityState === 'network_access_blocked') return 'network_access_blocked';
  if (connectivityState === 'internet_unreachable') return 'internet_unreachable';
  if (connectivityState === 'auth_unreachable' || connectivityState === 'gateway_unreachable') {
    return 'service_unreachable';
  }
  if (connectivityState == null && !gatewayReachable) return 'service_unreachable';
  if (isAuthFlowActive(authFlowStatus)) return 'active';
  if (authFlowStatus === 'timeout' || authFlowStatus === 'error') return 'retry';
  return 'ready';
}

export function shouldForceFreshLogin(status: LoginAuthFlowStatus): boolean {
  return status === 'timeout' || status === 'error';
}
