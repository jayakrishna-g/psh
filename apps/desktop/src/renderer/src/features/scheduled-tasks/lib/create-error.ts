/**
 * What to tell someone when creating or saving a task fails.
 *
 * Shared because there are two ways in now: the full form, which shows this
 * under its footer, and the one-click presets in a chat's details card, which
 * raise it as a toast. A 404 is not a server error here -- it is an older
 * runtime that has no scheduler at all, and saying so is the difference
 * between "try again" and "update the runtime".
 */
export function scheduleCreateError(err: unknown): string {
  const status = (err as Error & { status?: number }).status;
  if (status === 404) {
    return 'Scheduling is not available in this runtime version yet — update the runtime and try again.';
  }
  return err instanceof Error ? err.message : 'Failed to save task';
}
