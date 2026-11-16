import { BackoffPolicy, type BackoffPolicyOptions } from '../../runtime-supervision/backoff-policy.js';

export type BackgroundInstallRetry = {
  attempt: number;
  delayMs: number;
  nextRetryAt: number;
};

export type BackgroundInstallOptions<T> = {
  key: string;
  retry?: BackoffPolicyOptions;
  signal?: AbortSignal;
  run: () => Promise<T>;
  onRetry?: (error: unknown, retry: BackgroundInstallRetry) => void;
  onSettled?: (result: T) => void;
  onFailed?: (error: unknown) => void;
  failureValue: () => T;
};

const backgroundRuns = new Map<string, Promise<unknown>>();
const completedBackgroundRuns = new Set<string>();

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Background install aborted.');
}

async function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortReason(signal);
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timeout.unref?.();
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal ? abortReason(signal) : new Error('Background install aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runInstallUntilComplete<T>(options: Omit<BackgroundInstallOptions<T>, 'key' | 'failureValue' | 'onSettled' | 'onFailed'>): Promise<T> {
  const backoff = new BackoffPolicy({
    ...options.retry,
    maxFailures: options.retry?.maxFailures ?? Number.POSITIVE_INFINITY,
  });

  for (;;) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    try {
      const result = await options.run();
      backoff.reset();
      return result;
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      const decision = backoff.recordFailure();
      const delayMs = decision.delayMs;
      const nextRetryAt = delayMs > 0 ? Date.now() + delayMs : Date.now();
      options.onRetry?.(error, {
        attempt: decision.attempt,
        delayMs,
        nextRetryAt,
      });
      if (decision.circuitOpen) throw error;
      await waitForRetry(delayMs, options.signal);
    }
  }
}

export function startBackgroundInstall<T>(options: BackgroundInstallOptions<T>): Promise<T> | null {
  if (completedBackgroundRuns.has(options.key)) return null;
  const existing = backgroundRuns.get(options.key) as Promise<T> | undefined;
  if (existing) return existing;

  const run = runInstallUntilComplete(options)
    .then((result) => {
      completedBackgroundRuns.add(options.key);
      options.onSettled?.(result);
      return result;
    })
    .catch((error) => {
      options.onFailed?.(error);
      return options.failureValue();
    })
    .finally(() => {
      backgroundRuns.delete(options.key);
    });
  backgroundRuns.set(options.key, run);
  return run;
}
