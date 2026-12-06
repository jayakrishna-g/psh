/** Workspace-relative file identity, shared by Explorer, Search and editor docks. */
export const WORKSPACE_FILE_DRAG_TYPE = 'application/x-cairnly-workspace-file';
export type WorkspaceFileDrag = { workspaceId: string; paths: string[] };

export function readWorkspaceFileDrag(
  raw: string,
  workspaceId: string,
): WorkspaceFileDrag | null {
  try {
    const value = JSON.parse(raw) as Partial<WorkspaceFileDrag>;
    if (
      value.workspaceId !== workspaceId ||
      !Array.isArray(value.paths) ||
      value.paths.length === 0 ||
      value.paths.length > 100
    )
      return null;
    if (
      !value.paths.every(
        (path) =>
          typeof path === 'string' &&
          path.length > 0 &&
          !path.startsWith('/') &&
          !path.includes('\\') &&
          !path.includes('\0') &&
          !path
            .split('/')
            .some(
              (segment) =>
                segment === '..' || segment === '' || segment === '.',
            ) &&
          !/^[A-Za-z]:/.test(path),
      )
    )
      return null;
    return { workspaceId, paths: [...new Set(value.paths)] };
  } catch {
    return null;
  }
}
