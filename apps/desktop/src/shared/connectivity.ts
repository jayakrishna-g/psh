import type {
  RuntimeConnectivityFacts,
  RuntimeConnectivityStatus,
} from 'cairnly-runtime-bindings';

export type DesktopConnectivityFacts = RuntimeConnectivityFacts;
export type DesktopConnectivityStatus = RuntimeConnectivityStatus;

export type ConnectivityTarget = 'auth' | 'gateway';

export type ConnectivityMessageKey =
  | 'checking'
  | 'network_offline'
  | 'network_access_blocked'
  | 'internet_unreachable'
  | 'auth_unreachable'
  | 'gateway_unreachable'
  | 'reachable';

export function connectivityState(
  connectivity: DesktopConnectivityStatus | null,
  legacyGatewayReachable: boolean,
  target: ConnectivityTarget,
): ConnectivityMessageKey {
  if (!connectivity) {
    // Do not open a connectivity-gated action before the current Runtime has
    // published its first structured sample. The legacy false value can still
    // identify a known outage while that sample is unavailable.
    return legacyGatewayReachable ? 'checking' : `${target}_unreachable`;
  }

  const facts = connectivity.effective;
  const targetReachable = target === 'auth'
    ? facts.authReachable
    : facts.gatewayReachable;

  // A downstream success is authoritative for that consumer even if an
  // independent diagnostic endpoint is blocked by policy on this machine.
  if (targetReachable === true) return 'reachable';
  if (facts.networkLinkAvailable === false) return 'network_offline';
  if (facts.internetReachable === false) {
    return isSocketForbidden(facts.reasons.internet_reachable)
      ? 'network_access_blocked'
      : 'internet_unreachable';
  }
  if (targetReachable === false) {
    const targetReason = target === 'auth'
      ? facts.reasons.auth_reachable
      : facts.reasons.gateway_reachable;
    return isSocketForbidden(targetReason)
      ? 'network_access_blocked'
      : `${target}_unreachable`;
  }
  return 'checking';
}

function isSocketForbidden(reason: string | undefined): boolean {
  return reason === 'socket_forbidden';
}
