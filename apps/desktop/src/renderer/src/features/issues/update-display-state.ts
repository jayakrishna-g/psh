export type UpdaterDisplayStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'error'
  | 'not_available';

export type UpdaterDisplayState = {
  status: UpdaterDisplayStatus;
  error: string | null;
};

export function messageFromActionError(error: unknown): string | null {
  if (!error) return null;
  return error instanceof Error ? error.message : 'Operation failed';
}

export function resolveUpdaterDisplayState(input: {
  status: UpdaterDisplayStatus;
  ipcError: string | null;
  actionError?: unknown;
}): UpdaterDisplayState {
  const actionError = messageFromActionError(input.actionError);
  if (actionError) {
    return { status: 'error', error: actionError };
  }
  return { status: input.status, error: input.ipcError };
}
