/** The projects without a folder, as one string that stays equal while they do. */
export function projectlessKey(workspaces: ReadonlyArray<{ id: string; is_projectless?: boolean | null }>): string {
  return workspaces.filter((workspace) => workspace.is_projectless === true).map((workspace) => workspace.id).join('\n');
}

/** A projectless chat has no project folder to move. */
export function canHandOffWorkspace(available: boolean, projectless: string, workspaceId: string): boolean {
  return available && !projectless.split('\n').includes(workspaceId);
}
