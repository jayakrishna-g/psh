const AUTH_CONNECTIVITY_FAILURE_REASONS = new Set([
  'timeout',
  'proxy_failed',
  'tls_failed',
  'dns_failed',
  'socket_forbidden',
  'connection_failed',
  // Named connect failures. The Runtime used to collapse these into
  // 'connection_failed'; they must stay recognised here or a VPN-down sign-in
  // silently falls back to the generic "sign-in failed" copy.
  'connection_refused',
  'network_unreachable',
  'host_unreachable',
]);

export function isAuthConnectivityFailureReason(reason: unknown): reason is string {
  return typeof reason === 'string' && AUTH_CONNECTIVITY_FAILURE_REASONS.has(reason);
}

export function authCallbackFailureMessage({
  kind,
  message,
  reason,
}: {
  kind: string;
  message: string;
  reason: string | null;
}): string {
  if (isAuthConnectivityFailureReason(reason)) {
    return "Cairnly couldn't reach its sign-in service over the network. Check your network connection and firewall, then sign in again.";
  }
  if (kind === 'token_exchange_failed') {
    return 'The sign-in request could not be completed. Please sign in again.';
  }
  return message || 'Sign-in failed during the browser callback.';
}
