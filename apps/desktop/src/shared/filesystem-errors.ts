// Electron's invoke bridge preserves the message, but not custom Error fields.
export const WORKSPACE_FILES_UNAVAILABLE = 'Workspace files are temporarily unavailable. Check the connection and retry.';

export function isWorkspaceFilesUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message.includes(WORKSPACE_FILES_UNAVAILABLE);
}
