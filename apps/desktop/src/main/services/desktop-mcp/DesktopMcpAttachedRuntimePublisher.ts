import log from 'electron-log/main.js';
import type { DesktopMcpConnectionInfo } from './DesktopMcpProcessHost.js';
import { sleep } from '../../../shared/async.js';
import { desktopHttp } from '../../net/desktop-fetch.js';

export type DesktopMcpAttachedRuntimePublisherOptions = {
  runtimeUrl?: string | null;
  intervalMs?: number;
  maxInitialAttempts?: number;
  retryDelayMs?: number;
};

const DEFAULT_INTERVAL_MS = 15_000;
const DEFAULT_MAX_INITIAL_ATTEMPTS = 10;
const DEFAULT_RETRY_DELAY_MS = 500;

export class DesktopMcpAttachedRuntimePublisher {
  private readonly runtimeUrl: string | null;
  private readonly intervalMs: number;
  private readonly maxInitialAttempts: number;
  private readonly retryDelayMs: number;
  private connection: DesktopMcpConnectionInfo | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private publishedOnce = false;

  constructor(options: DesktopMcpAttachedRuntimePublisherOptions = {}) {
    this.runtimeUrl = normalized(options.runtimeUrl ?? process.env.CAIRNLY_RUNTIME_URL);
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.maxInitialAttempts = options.maxInitialAttempts ?? DEFAULT_MAX_INITIAL_ATTEMPTS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  }

  async start(connection: DesktopMcpConnectionInfo): Promise<void> {
    if (!this.runtimeUrl) return;
    this.connection = connection;
    await this.publishWithRetry();
    this.ensureInterval();
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    this.connection = null;
    this.inFlight = null;
    this.publishedOnce = false;
  }

  private ensureInterval(): void {
    if (this.interval || !this.runtimeUrl) return;
    this.interval = setInterval(() => {
      void this.publishLatest();
    }, this.intervalMs);
    const maybeNodeTimer = this.interval as { unref?: () => void };
    maybeNodeTimer.unref?.();
  }

  private async publishWithRetry(): Promise<void> {
    for (let attempt = 1; attempt <= this.maxInitialAttempts; attempt += 1) {
      if (await this.publishLatest({ logFailure: attempt === this.maxInitialAttempts })) return;
      if (attempt < this.maxInitialAttempts) {
        await sleep(this.retryDelayMs);
      }
    }
  }

  private publishLatest(options: { logFailure?: boolean } = {}): Promise<boolean> {
    if (this.inFlight) {
      return this.inFlight.then(() => true).catch(() => false);
    }
    this.inFlight = this.publishOnce(options).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight.then(() => true).catch(() => false);
  }

  private async publishOnce(options: { logFailure?: boolean } = {}): Promise<void> {
    if (!this.runtimeUrl || !this.connection) return;
    const endpoint = new URL('/api/desktop-mcp/config', this.runtimeUrl);
    try {
      const response = await desktopHttp(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          url: this.connection.url,
          token: this.connection.token,
        }),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const result = await response.json().catch(() => null);
      const changed = isChangedResponse(result);
      if (!this.publishedOnce || changed) {
        log.info('[desktop-mcp] published connection to attached runtime', {
          runtimeUrl: this.runtimeUrl,
          changed,
        });
      }
      this.publishedOnce = true;
    } catch (error) {
      if (options.logFailure ?? true) {
        log.warn('[desktop-mcp] failed to publish connection to attached runtime', {
          runtimeUrl: this.runtimeUrl,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }
}

function normalized(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function isChangedResponse(value: unknown): boolean | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const changed = (value as { changed?: unknown }).changed;
  return typeof changed === 'boolean' ? changed : undefined;
}
