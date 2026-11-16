const reportedErrors = new WeakSet<object>();

/** Mark an error whose owning feature already published its user-facing issue. */
export function markIssueReported(error: unknown): Error {
  const normalized = error instanceof Error ? error : new Error(String(error));
  reportedErrors.add(normalized);
  return normalized;
}

export function isIssueReported(error: unknown): boolean {
  return typeof error === 'object' && error !== null && reportedErrors.has(error);
}
