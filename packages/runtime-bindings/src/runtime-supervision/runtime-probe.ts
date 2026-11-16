import { httpFetch } from '../core/http.js';
import type { RuntimeCliAdapter, RuntimeCliStatus } from '../node-runtime/runtime-cli.js';
import {
  parseRuntimeConnectivityStatus,
  type RuntimeConnectivityStatus,
} from './connectivity.js';

export type RuntimeReadyFailure = {
  status: number | null;
  code?: string;
  message: string;
  requestId?: string | null;
  details?: unknown;
};

export type RuntimeConnectivityRecheck = {
  gatewayReachable: boolean;
  connectivity: RuntimeConnectivityStatus | null;
};

export type RuntimeProbeSnapshot = {
  cli: RuntimeCliStatus | null;
  running: boolean;
  runtimeUrl: string | null;
  healthOk: boolean;
  readyOk: boolean;
  readyFailure: RuntimeReadyFailure | null;
  /** The ready daemon differs from the connection the host last adopted. */
  connectionChanged?: boolean;
  error: Error | null;
  /**
   * Gateway reachability as reported by the runtime's background health check.
   * `true` = gateway reachable, `false` = unreachable, `null` = not yet checked
   * or runtime doesn't support the field.
   *
   * The runtime owns the gateway relationship — clients should read this field
   * instead of polling the gateway directly.
   */
  gatewayReachable: boolean | null;
  connectivity: RuntimeConnectivityStatus | null;
  /**
   * Runtime version string from the `/health` endpoint.
   * Used by the supervisor to detect version mismatch even though `/health`
   * is exempt from the version middleware (no 409).
   */
  runtimeVersion: string | null;
};

export class RuntimeProbe {
  private readonly adapter: RuntimeCliAdapter;
  private readonly fetchImpl: typeof fetch;

  constructor(adapter: RuntimeCliAdapter, fetchImpl: typeof fetch = httpFetch) {
    this.adapter = adapter;
    this.fetchImpl = fetchImpl;
  }

  async snapshot(runtimeUrlHint?: string | null): Promise<RuntimeProbeSnapshot> {
    let cli: RuntimeCliStatus | null = null;
    try {
      cli = await this.adapter.status();
    } catch (error) {
      return {
        cli: null,
        running: false,
        runtimeUrl: runtimeUrlHint ?? null,
        healthOk: false,
        readyOk: false,
        readyFailure: null,
        error: error instanceof Error ? error : new Error(String(error)),
        gatewayReachable: null,
        connectivity: null,
        runtimeVersion: null,
      };
    }

    const managed = !this.adapter.commandInfo().command.startsWith('attached:');
    const runtimeUrl = managed
      ? runtimeUrlFromStatus(cli)
      : runtimeUrlHint ?? runtimeUrlFromStatus(cli);
    if (!cli.running || !runtimeUrl) {
      return {
        cli,
        running: false,
        runtimeUrl,
        healthOk: false,
        readyOk: false,
        readyFailure: null,
        error: null,
        gatewayReachable: null,
        connectivity: null,
        runtimeVersion: null,
      };
    }

    if (managed) {
      return {
        cli, running: cli.running, runtimeUrl,
        healthOk: cli.healthy, readyOk: cli.ready === true,
        connectionChanged: Boolean(runtimeUrlHint && runtimeUrlHint !== runtimeUrl)
          || cli.authToken !== this.adapter.authToken(),
        readyFailure: cli.readyError ? {
          status: null, code: cli.readyError.error, message: cli.readyError.message,
          requestId: cli.readyError.request_id, details: cli.readyError.details,
        } : null,
        error: null,
        gatewayReachable: cli.gatewayReachable ?? null,
        connectivity: parseRuntimeConnectivityStatus(cli.connectivity),
        runtimeVersion: cli.version,
      };
    }

    // Explicitly attached runtimes have no managed CLI lifecycle.
    const healthResult = await this.checkHealth(runtimeUrl);
    const ready = await this.checkReady(runtimeUrl);
    return {
      cli,
      running: true,
      runtimeUrl,
      healthOk: healthResult.ok,
      readyOk: ready.ok,
      readyFailure: ready.failure,
      error: null,
      gatewayReachable: healthResult.gatewayReachable,
      connectivity: healthResult.connectivity,
      runtimeVersion: healthResult.runtimeVersion,
    };
  }

  async checkReady(runtimeUrl: string): Promise<{ ok: boolean; failure: RuntimeReadyFailure | null }> {
    try {
      const response = await this.fetchImpl(`${runtimeUrl}/ready`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return { ok: true, failure: null };
      const failure = await parseReadyFailure(response);
      return { ok: false, failure };
    } catch (error) {
      return {
        ok: false,
        failure: {
          status: null,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  async recheckGateway(runtimeUrl: string): Promise<boolean> {
    return (await this.recheckConnectivity(runtimeUrl)).gatewayReachable;
  }

  async recheckConnectivity(runtimeUrl: string): Promise<RuntimeConnectivityRecheck> {
    const response = await this.fetchImpl(`${runtimeUrl}/health/recheck`, {
      method: 'POST',
      signal: AbortSignal.timeout(7_000),
    });
    if (!response.ok) {
      throw new Error(`Gateway recheck failed with HTTP ${response.status}`);
    }
    const body = await response.json() as {
      gateway_reachable?: boolean;
      connectivity?: unknown;
    };
    if (typeof body.gateway_reachable !== 'boolean') {
      throw new Error('Gateway recheck returned an invalid response');
    }
    return {
      gatewayReachable: body.gateway_reachable,
      connectivity: parseRuntimeConnectivityStatus(body.connectivity),
    };
  }

  private async checkHealth(runtimeUrl: string): Promise<{
    ok: boolean;
    gatewayReachable: boolean | null;
    connectivity: RuntimeConnectivityStatus | null;
    runtimeVersion: string | null;
  }> {
    try {
      const response = await this.fetchImpl(`${runtimeUrl}/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (!response.ok) {
        return {
          ok: false,
          gatewayReachable: null,
          connectivity: null,
          runtimeVersion: null,
        };
      }

      // Parse gateway_reachable and version from the health response body.
      // The runtime's background checker caches gateway status and includes
      // it in every /health response.  null means the runtime hasn't checked
      // yet or the field is absent (older runtime version).
      try {
        const body = await response.json() as {
          gateway_reachable?: boolean | null;
          connectivity?: unknown;
          version?: string;
        };
        const gw = body.gateway_reachable;
        return {
          ok: true,
          gatewayReachable: typeof gw === 'boolean' ? gw : null,
          connectivity: parseRuntimeConnectivityStatus(body.connectivity),
          runtimeVersion: typeof body.version === 'string' ? body.version : null,
        };
      } catch {
        return {
          ok: true,
          gatewayReachable: null,
          connectivity: null,
          runtimeVersion: null,
        };
      }
    } catch {
      return {
        ok: false,
        gatewayReachable: null,
        connectivity: null,
        runtimeVersion: null,
      };
    }
  }
}

function runtimeUrlFromStatus(status: RuntimeCliStatus): string | null {
  return typeof status.port === 'number' ? `http://127.0.0.1:${status.port}` : null;
}

async function parseReadyFailure(response: Response): Promise<RuntimeReadyFailure> {
  const requestIdHeader = response.headers.get('X-Request-ID');
  const rawText = await response.text().catch(() => '');
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as {
        code?: unknown;
        message?: unknown;
        request_id?: unknown;
        details?: unknown;
      };
      return {
        status: response.status,
        code: typeof parsed.code === 'string' ? parsed.code : undefined,
        message: typeof parsed.message === 'string' ? parsed.message : `Runtime readiness failed: ${response.status}`,
        requestId:
          typeof parsed.request_id === 'string'
            ? parsed.request_id
            : requestIdHeader,
        details: parsed.details,
      };
    } catch {
      return {
        status: response.status,
        message: rawText,
        requestId: requestIdHeader,
      };
    }
  }
  return {
    status: response.status,
    message: `Runtime readiness failed: ${response.status}`,
    requestId: requestIdHeader,
  };
}
