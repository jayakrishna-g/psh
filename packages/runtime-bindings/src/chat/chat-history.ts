export const WORKSPACE_HISTORY_PAGE_SIZE = 40;

export function coerceWorkspaceHistoryLimit(
  value: unknown,
  fallback = WORKSPACE_HISTORY_PAGE_SIZE,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

export function nextWorkspaceHistoryLimit(
  current: number,
  pageSize = WORKSPACE_HISTORY_PAGE_SIZE,
): number {
  return coerceWorkspaceHistoryLimit(current, WORKSPACE_HISTORY_PAGE_SIZE)
    + coerceWorkspaceHistoryLimit(pageSize, WORKSPACE_HISTORY_PAGE_SIZE);
}
