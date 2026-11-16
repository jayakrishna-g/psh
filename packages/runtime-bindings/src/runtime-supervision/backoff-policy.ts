export type BackoffDecision = {
  attempt: number;
  delayMs: number;
  circuitOpen: boolean;
  nextRetryAt: number | null;
};

export type BackoffPolicyOptions = {
  delaysMs?: number[];
  maxFailures?: number;
  windowMs?: number;
  jitterRatio?: number;
  random?: () => number;
};

const DEFAULT_DELAYS_MS = [500, 1_000, 2_000, 5_000, 10_000, 30_000];

export class BackoffPolicy {
  private readonly delaysMs: number[];
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;
  private failures: number[] = [];

  constructor(options: BackoffPolicyOptions = {}) {
    this.delaysMs = options.delaysMs ?? DEFAULT_DELAYS_MS;
    this.maxFailures = options.maxFailures ?? 5;
    this.windowMs = options.windowMs ?? 10 * 60_000;
    this.jitterRatio = options.jitterRatio ?? 0.2;
    this.random = options.random ?? Math.random;
  }

  recordFailure(now = Date.now()): BackoffDecision {
    this.prune(now);
    this.failures.push(now);
    const attempt = this.failures.length;
    const circuitOpen = attempt >= this.maxFailures;
    if (circuitOpen) {
      return { attempt, delayMs: 0, circuitOpen, nextRetryAt: null };
    }
    const baseDelay = this.delaysMs[Math.min(attempt - 1, this.delaysMs.length - 1)] ?? DEFAULT_DELAYS_MS[0];
    const jitter = Math.floor(baseDelay * this.jitterRatio * this.random());
    const delayMs = baseDelay + jitter;
    return { attempt, delayMs, circuitOpen: false, nextRetryAt: now + delayMs };
  }

  reset(): void {
    this.failures = [];
  }

  failureCount(now = Date.now()): number {
    this.prune(now);
    return this.failures.length;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    this.failures = this.failures.filter((ts) => ts >= cutoff);
  }
}
