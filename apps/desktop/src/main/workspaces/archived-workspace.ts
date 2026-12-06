import { isRuntimeError } from 'cairnly-runtime-bindings/api';

/**
 * Runtime refused an ordinary registration because this user archived the
 * project. Only an explicit open (Open Folder, `cairnly .`, recycle-bin restore)
 * sends `restore_archived`; background activations must not.
 */
export function isWorkspaceArchivedError(error: unknown): boolean {
  return isRuntimeError(error) && error.status === 409 && error.code === 'workspace_archived';
}
