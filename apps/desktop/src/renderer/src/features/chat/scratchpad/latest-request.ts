/** Mutable generation shared with React refs without importing React here. */
export type ScratchpadRequestGeneration = { current: number };

/**
 * Start a latest-wins request and return a predicate the completion path can
 * use before publishing state. Starting or invalidating another request makes
 * every older predicate return false.
 */
export function beginLatestScratchpadRequest(
  generation: ScratchpadRequestGeneration,
): () => boolean {
  const requestGeneration = ++generation.current;
  return () => generation.current === requestGeneration;
}

/** Invalidate every in-flight request without starting another one. */
export function invalidateScratchpadRequests(
  generation: ScratchpadRequestGeneration,
): void {
  generation.current += 1;
}
