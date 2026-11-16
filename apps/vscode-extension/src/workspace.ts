export function resolvePreferredWorkspaceFolder<T>(
  workspaceFolders: readonly T[] | undefined,
  activeWorkspaceFolder: T | null | undefined,
): T | null {
  if (activeWorkspaceFolder) {
    return activeWorkspaceFolder;
  }
  return workspaceFolders?.[0] ?? null;
}
