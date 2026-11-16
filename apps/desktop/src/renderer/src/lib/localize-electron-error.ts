type ErrorTranslate = (key: string, options?: Record<string, unknown>) => string;

export function localizeElectronErrorMessage(
  message: string | null | undefined,
  t: ErrorTranslate,
): string | null {
  if (!message) return null;
  const trimmed = message.trim();

  if (trimmed === 'Workspace name cannot be empty.') return t('workspace_name_empty');
  if (/^Local workspace .+ was not found\.$/.test(trimmed)) return t('workspace_not_found');
  if (trimmed === 'Folder name is required.') return t('folder_name_required');
  if (trimmed === 'Folder name cannot contain path separators.') return t('folder_name_path_separator');
  if (trimmed === 'Folder name cannot contain null bytes.') return t('folder_name_null_bytes');
  if (trimmed === 'Parent path is not a folder.') return t('parent_path_not_folder');

  const outsideWorkspace = /^Path is outside the workspace root: (.*)$/.exec(trimmed);
  if (outsideWorkspace) {
    return t('path_outside_workspace_root', { path: outsideWorkspace[1] });
  }

  const missingFolder = /^The folder (.+) no longer exists, so the project cannot come back\.$/.exec(trimmed);
  if (missingFolder) return t('recycle_bin_folder_missing', { path: missingFolder[1] });
  if (/^Deleted workspace .+ is not in the recycle bin\.$/.test(trimmed)) return t('recycle_bin_entry_missing');
  if (trimmed === 'The local runtime is not ready yet.') return t('local_runtime_not_ready');

  return null;
}

export function messageFromElectronError(
  error: unknown,
  fallback: string,
  t: ErrorTranslate,
): string {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : null;
  if (!message) return fallback;
  return localizeElectronErrorMessage(message, t) ?? message;
}
