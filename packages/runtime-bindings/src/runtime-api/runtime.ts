import { httpFetch } from '../core/http.js';
import { compareSemverLikeVersions } from '../node-runtime/semver-utils.js';
import { runtimeClientIdentity } from '../core/client-identity.js';
import { runtimeAuthHeaders } from '../core/runtime-auth.js';

// Keep in sync with local_runtime.version.RUNTIME_API_VERSION.
export const REQUIRED_RUNTIME_API_VERSION = 3;

export type RuntimeHealth = {
  ok?: boolean;
  version?: string;
  variant?: string;
  pid?: number;
  storage_owner_id?: string;
  scope_user_id?: string | null;
  api_version?: number;
  gateway_reachable?: boolean | null;
  features?: {
    composer_preferences?: boolean;
    store_proxy?: boolean;
    streaming_text_delta?: boolean;
  };
};

export type RuntimeActivityChat = {
  chat_id: string;
  workspace_id?: string | null;
  title?: string | null;
};

export type RuntimeActivity = {
  active: boolean;
  turns: number;
  background_tasks: number;
  waiting_for_input: number;
  running_chats: RuntimeActivityChat[];
  waiting_for_input_chats: RuntimeActivityChat[];
};

export type RuntimeCompatibilityRequirement = {
  runtimeVersion?: string | null;
  apiVersion?: number | null;
  variant?: string | null;
};

export type RuntimeReadyErrorEnvelope = {
  retryable?: boolean;
  code: string;
  message: string;
  request_id?: string;
  details?: unknown;
};

export class RuntimeReadyError extends Error {
  readonly retryable?: boolean;
  readonly status: number | null;
  readonly code: string;
  readonly request_id: string;
  readonly details?: unknown;

  constructor(status: number | null, envelope: RuntimeReadyErrorEnvelope) {
    super(envelope.message);
    this.name = 'RuntimeReadyError';
    this.status = status;
    this.retryable = envelope.retryable;
    this.code = envelope.code;
    this.request_id = envelope.request_id ?? '';
    this.details = envelope.details;
  }
}

const REQUIRED_RUNTIME_FEATURES = {
  composer_preferences: true,
  store_proxy: true,
  streaming_text_delta: true,
};

export function compareReleaseVersions(left: string, right: string): number {
  return compareSemverLikeVersions(left, right);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function waitForHealth(
  url: string,
  timeout = 10_000,
  fetchImpl: typeof fetch = httpFetch,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const response = await fetchImpl(`${url}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // Daemon still starting.
    }
    await delay(200);
  }
  throw new Error('Runtime daemon did not become ready in time.');
}

/**
 * Bounded so a stalled connection cannot wedge callers that gate behavior
 * on the probe (status fast paths, supervisor polling): past the timeout
 * the request aborts and the probe reports "not healthy" (null).
 */
export const RUNTIME_HEALTH_PROBE_TIMEOUT_MS = 5_000;

export async function fetchRuntimeHealth(
  url: string,
  fetchImpl: typeof fetch = httpFetch,
  timeoutMs = RUNTIME_HEALTH_PROBE_TIMEOUT_MS,
): Promise<RuntimeHealth | null> {
  try {
    const signal = typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const response = await fetchImpl(`${url}/health`, { signal });
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as RuntimeHealth;
  } catch {
    return null;
  }
}

export const RUNTIME_ACTIVITY_PROBE_TIMEOUT_MS = 2_000;

/**
 * Authenticated user-activity probe used by trusted desktop surfaces.
 *
 * Activity is deliberately separate from `/health`: liveness remains public
 * and cheap, while chat titles and user-scoped state require the runtime
 * transport token. Poll failures return null so callers can apply their own
 * power-management and stale-state policy without emitting transport alerts.
 */
export async function fetchRuntimeActivity(
  url: string,
  fetchImpl: typeof fetch = httpFetch,
  timeoutMs = RUNTIME_ACTIVITY_PROBE_TIMEOUT_MS,
): Promise<RuntimeActivity | null> {
  try {
    const identity = runtimeClientIdentity();
    const signal = typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const response = await fetchImpl(`${url.replace(/\/+$/, '')}/api/runtime/activity`, {
      signal,
      headers: {
        'X-Cairnly-Client-Name': identity.name,
        'X-Cairnly-Client-Version': identity.version,
        'X-Cairnly-Client-Variant': identity.variant,
        ...runtimeAuthHeaders(url),
      },
    });
    if (!response.ok) return null;
    return (await response.json()) as RuntimeActivity;
  } catch {
    return null;
  }
}

/**
 * Service-level readiness probe.
 *
 * Distinct from `/health` (which is process-level liveness): `/ready` returns
 * 200 only when the SessionManager is constructed and the DB is open.
 * Bootstrap callers should poll this — the FastAPI app may bind a port and
 * start serving before the lifespan startup hook has finished.
 *
 * Returns:
 *   - `true` when the runtime is fully ready
 *   - `false` when the runtime is still initializing (503 response) or
 *     unreachable
 */
export async function fetchRuntimeReady(
  url: string,
  fetchImpl: typeof fetch = httpFetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(`${url}/ready`);
    return response.ok;
  } catch {
    return false;
  }
}

export async function fetchRuntimeReadyError(
  url: string,
  fetchImpl: typeof fetch = httpFetch,
): Promise<RuntimeReadyError | null> {
  try {
    const response = await fetchImpl(`${url}/ready`);
    if (response.ok) return null;
    const requestIdHeader = response.headers.get('X-Request-ID') ?? '';
    const rawText = await response.text().catch(() => '');
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText) as Partial<RuntimeReadyErrorEnvelope>;
        if (typeof parsed.message === 'string') {
          return new RuntimeReadyError(response.status, {
            code: typeof parsed.code === 'string' ? parsed.code : 'not_ready',
            message: parsed.message,
            request_id:
              typeof parsed.request_id === 'string' && parsed.request_id
                ? parsed.request_id
                : requestIdHeader,
            details: parsed.details,
          });
        }
      } catch {
        return new RuntimeReadyError(response.status, {
          code: 'not_ready',
          message: rawText,
          request_id: requestIdHeader,
        });
      }
    }
    return new RuntimeReadyError(response.status, {
      code: 'not_ready',
      message: `Runtime readiness check failed: ${response.status}`,
      request_id: requestIdHeader,
    });
  } catch (error) {
    return new RuntimeReadyError(null, {
      code: 'runtime_unreachable',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Wait for `/ready` to return 200, polling on a fixed interval.
 *
 * Used by bootstrap to block until the runtime is *usable* (not just
 * listening). Throws if the timeout expires without a successful probe.
 */
export async function waitForReady(
  url: string,
  timeout = 30_000,
  fetchImpl: typeof fetch = httpFetch,
): Promise<void> {
  const start = Date.now();
  let lastError: RuntimeReadyError | null = null;
  while (Date.now() - start < timeout) {
    const error = await fetchRuntimeReadyError(url, fetchImpl);
    if (error == null) {
      return;
    }
    lastError = error;
    await delay(200);
  }
  throw lastError ?? new RuntimeReadyError(null, {
    code: 'runtime_ready_timeout',
    message: 'Runtime did not become ready in time.',
  });
}

export function isCompatibleRuntime(
  health: RuntimeHealth | null,
  requirement: RuntimeCompatibilityRequirement | null = null,
): boolean {
  const requiredApiVersion = requirement?.apiVersion ?? REQUIRED_RUNTIME_API_VERSION;
  const requiredRuntimeVersion = requirement?.runtimeVersion ?? null;
  const requiredVariant = requirement?.variant ?? null;
  const versionMatches =
    requiredRuntimeVersion === null
      ? true
      : typeof health?.version === 'string' &&
        compareReleaseVersions(health.version, requiredRuntimeVersion) >= 0;
  const variantMatches =
    requiredVariant === null
      ? true
      : health?.variant === requiredVariant;

  return (
    health?.api_version === requiredApiVersion &&
    health.features?.composer_preferences === REQUIRED_RUNTIME_FEATURES.composer_preferences &&
    health.features?.store_proxy === REQUIRED_RUNTIME_FEATURES.store_proxy &&
    health.features?.streaming_text_delta === REQUIRED_RUNTIME_FEATURES.streaming_text_delta &&
    versionMatches &&
    variantMatches
  );
}

export async function ensureRuntimeUrl(
  options: import('../node-runtime/runtime-cli.js').RuntimeBootstrapOptions = {},
): Promise<string> {
  const { createLocalRuntimeCliAdapter } = await import('../node-runtime/runtime-cli.js');
  return await createLocalRuntimeCliAdapter(options).ensureReady();
}

export async function restartRuntime(
  options: import('../node-runtime/runtime-cli.js').RuntimeBootstrapOptions = {},
): Promise<string> {
  const { createLocalRuntimeCliAdapter } = await import('../node-runtime/runtime-cli.js');
  return await createLocalRuntimeCliAdapter(options).restart();
}
