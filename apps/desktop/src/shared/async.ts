/** Throw a cancellation error if `signal` has already aborted. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Operation cancelled.');
  }
}

/**
 * Resolve after `ms`, rejecting immediately (and on later abort) when `signal`
 * fires. The rejection message contains "cancelled" so desktop MCP tool calls
 * surface a consistent cancellation error to the agent.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Operation cancelled.'));
  }
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = (): void => {
      cleanup();
      reject(new Error('Operation cancelled.'));
    };
    function cleanup(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
