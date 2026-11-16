export type WorkspaceRuntimeUrls = Record<string, string | null>;

type ResolveWorkspaceRuntimeUrlOptions = {
  workspaceId: string | null | undefined;
  appRuntimeUrl: string | null;
  workspaceRuntimeUrls: WorkspaceRuntimeUrls;
};

export function resolveWorkspaceRuntimeUrl({
  workspaceId,
  appRuntimeUrl,
  workspaceRuntimeUrls,
}: ResolveWorkspaceRuntimeUrlOptions): string | null {
  if (!workspaceId) return appRuntimeUrl;

  if (Object.prototype.hasOwnProperty.call(workspaceRuntimeUrls, workspaceId)) {
    return workspaceRuntimeUrls[workspaceId] ?? null;
  }

  // Workspace traffic must have an explicit binding. The app URL always
  // points at the local runtime and is not a safe fallback for SSH workspaces.
  return null;
}
