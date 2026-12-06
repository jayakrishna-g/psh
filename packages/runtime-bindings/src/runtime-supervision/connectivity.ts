export type RuntimeConnectivityFacts = {
  networkLinkAvailable: boolean | null;
  internetReachable: boolean | null;
  authReachable: boolean | null;
  gatewayReachable: boolean | null;
  reasons: Record<string, string>;
  latencyMs: Record<string, number>;
  checkedAt: string | null;
};

export type RuntimeConnectivityStatus = {
  observed: RuntimeConnectivityFacts;
  effective: RuntimeConnectivityFacts;
};

export function parseRuntimeConnectivityStatus(value: unknown): RuntimeConnectivityStatus | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const observed = parseFacts(raw.observed);
  const effective = parseFacts(raw.effective);
  if (observed && effective) return { observed, effective };

  // Compatibility with the first structured Runtime response. Older packaged
  // runtimes exposed one linear stage and one raw set of booleans.
  return parseLegacyConnectivityStatus(raw);
}

export function sameRuntimeConnectivityStatus(
  left: RuntimeConnectivityStatus,
  right: RuntimeConnectivityStatus | null,
): boolean {
  return right !== null
    && sameFacts(left.observed, right.observed)
    && sameFacts(left.effective, right.effective);
}

function parseFacts(value: unknown): RuntimeConnectivityFacts | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const networkLinkAvailable = nullableBoolean(raw.network_link_available);
  const internetReachable = nullableBoolean(raw.internet_reachable);
  const authReachable = nullableBoolean(raw.auth_reachable);
  const gatewayReachable = nullableBoolean(raw.gateway_reachable);
  if (
    networkLinkAvailable === undefined
    || internetReachable === undefined
    || authReachable === undefined
    || gatewayReachable === undefined
  ) return null;

  return {
    networkLinkAvailable,
    internetReachable,
    authReachable,
    gatewayReachable,
    reasons: stringRecord(raw.reasons),
    latencyMs: numberRecord(raw.latency_ms),
    checkedAt: typeof raw.checked_at === 'string' ? raw.checked_at : null,
  };
}

function parseLegacyConnectivityStatus(raw: Record<string, unknown>): RuntimeConnectivityStatus | null {
  const validStages = new Set([
    'checking',
    'network_offline',
    'private_network_unreachable',
    'cairnly_unreachable',
    'cairnly_reachable',
  ]);
  if (typeof raw.stage !== 'string' || !validStages.has(raw.stage)) return null;
  const network = nullableBoolean(raw.network_online);
  const cairnly = nullableBoolean(raw.cairnly_reachable);
  if (network === undefined || cairnly === undefined) return null;
  const reason = typeof raw.reason === 'string' ? raw.reason : null;
  const reasons: Record<string, string> = reason ? { gateway_reachable: reason } : {};
  const facts: RuntimeConnectivityFacts = {
    networkLinkAvailable: network,
    internetReachable: network,
    authReachable: cairnly,
    gatewayReachable: cairnly,
    reasons,
    latencyMs: {},
    checkedAt: null,
  };
  return { observed: facts, effective: facts };
}

function nullableBoolean(value: unknown): boolean | null | undefined {
  return typeof value === 'boolean' || value === null ? value : undefined;
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

function numberRecord(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
  );
}

function sameFacts(left: RuntimeConnectivityFacts, right: RuntimeConnectivityFacts): boolean {
  return left.networkLinkAvailable === right.networkLinkAvailable
    && left.internetReachable === right.internetReachable
    && left.authReachable === right.authReachable
    && left.gatewayReachable === right.gatewayReachable
    && sameRecord(left.reasons, right.reasons);
}

function sameRecord(
  left: Record<string, string | number>,
  right: Record<string, string | number>,
): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => left[key] === right[key]);
}
