type ScratchpadFolderPickerResult = {
  canceled: boolean;
  filePaths: string[];
};

type ScratchpadFolderPicker = () => Promise<ScratchpadFolderPickerResult>;

type ScratchpadWorkspaceSessionLookup = {
  getWorkspaceSession(workspaceId: string): Promise<{ kind: 'local' | 'ssh' }>;
};

/**
 * Validate a renderer folder request without activating or reconnecting its
 * workspace. The concrete Electron dialog stays injected at the IPC edge so
 * this read-only ownership boundary can be exercised without Electron.
 */
export async function selectScratchpadFolder(
  orchestrator: ScratchpadWorkspaceSessionLookup,
  workspaceId: unknown,
  pickFolder: ScratchpadFolderPicker,
): Promise<string | null> {
  if (
    typeof workspaceId !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(workspaceId)
  ) {
    throw new Error('A valid workspace is required to attach a folder.');
  }

  const session = await orchestrator.getWorkspaceSession(workspaceId);
  if (session.kind !== 'local') {
    throw new Error('Local folder attachments are unavailable for remote workspaces.');
  }

  const result = await pickFolder();
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
}
