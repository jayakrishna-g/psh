export type RemoteHostDescriptor = {
  host: string;
  user: string;
  port: number;
  identityFile?: string;
  configAlias?: string;
};

export const SSH_HOST_CONNECT_ATTEMPTS = 3;
export const SSH_HOST_RETRY_BASE_DELAY_MS = 1_000;
export const SSH_HOST_QUIET_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 300_000] as const;
export const SSH_HOST_QUIET_RETRY_JITTER = 0.2;

/**
 * Connection ownership follows the SSH endpoint, not a workspace path.
 * Config aliases remain distinct because they can carry different ProxyJump,
 * identity, and hostname settings even when their resolved hostnames match.
 */
export function buildRemoteHostId(config: RemoteHostDescriptor): string {
  const alias = config.configAlias?.trim().toLowerCase();
  // OpenSSH's explicit -l override applies even to config aliases, and POSIX
  // account names are case-sensitive. Neither may collapse into another login.
  const user = config.user.trim();
  const endpoint = alias
    ? `alias:${user}@${alias}:${config.port}`
    : `endpoint:${user}@${config.host.trim().toLowerCase()}:${config.port}`;
  const identity = config.identityFile?.trim();
  const identityPart = identity ? `|identity:${identity}` : '';
  return `ssh-host:${encodeURIComponent(`${endpoint}${identityPart}`)}`;
}

export function remoteHostLabel(config: RemoteHostDescriptor): string {
  return config.configAlias?.trim() || config.host.trim();
}

/**
 * Host registry entries and tunnels are scoped to the authenticated desktop
 * user. The public host id remains stable for UI/persistence while this key is
 * deliberately process-local.
 */
export function buildRemoteHostRegistryKey(hostId: string, authScope: string): string {
  return `${encodeURIComponent(authScope.trim())}:${hostId}`;
}

export function quietHostRetryDelayMs(
  retryIndex: number,
  random: () => number = Math.random,
): number {
  const boundedIndex = Math.max(0, Math.min(
    Math.floor(retryIndex),
    SSH_HOST_QUIET_RETRY_DELAYS_MS.length - 1,
  ));
  const base = SSH_HOST_QUIET_RETRY_DELAYS_MS[boundedIndex];
  const jitter = (random() * 2 - 1) * SSH_HOST_QUIET_RETRY_JITTER;
  return Math.max(1, Math.round(base * (1 + jitter)));
}

export type HostConnectionRetryOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  sleep?: (delayMs: number) => Promise<void>;
  onAttempt?: (attempt: number) => void;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
};

export class HostConnectionCoordinator<T> {
  private readonly inFlight = new Map<string, Promise<T>>();

  isRunning(hostId: string): boolean {
    return this.inFlight.has(hostId);
  }

  current(hostId: string): Promise<T> | null {
    return this.inFlight.get(hostId) ?? null;
  }

  run(hostId: string, operation: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(hostId);
    if (existing) return existing;

    // Defer the operation by one microtask so the promise is registered
    // before any synchronous work inside the connector can re-enter here.
    const connection = Promise.resolve().then(operation);
    this.inFlight.set(hostId, connection);
    const clear = (): void => {
      if (this.inFlight.get(hostId) === connection) {
        this.inFlight.delete(hostId);
      }
    };
    void connection.then(clear, clear);
    return connection;
  }
}

/**
 * Serialize connection workflows by physical SSH host without sharing their
 * results. The auth-scoped coordinator above coalesces duplicate requests for
 * one registry entry; this queue additionally prevents an old auth scope and a
 * new auth scope from bootstrapping the same remote installation concurrently.
 */
export class HostOperationSerializer {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(hostId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(hostId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(hostId, tail);
    void tail.then(() => {
      if (this.tails.get(hostId) === tail) {
        this.tails.delete(hostId);
      }
    });
    return result;
  }
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

export async function withHostConnectionBackoff<T>(
  runAttempt: (attempt: number) => Promise<T>,
  options: HostConnectionRetryOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? SSH_HOST_CONNECT_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? SSH_HOST_RETRY_BASE_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    options.onAttempt?.(attempt);
    try {
      return await runAttempt(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || options.shouldRetry?.(error, attempt) === false) {
        throw error;
      }
      await sleep(baseDelayMs * (2 ** (attempt - 1)));
    }
  }

  throw lastError instanceof Error ? lastError : new Error('SSH host connection failed');
}
