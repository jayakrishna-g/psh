/** Electron wraps errors thrown by IPC handlers; show only the handler's message. */
export function handoffErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/^Error invoking remote method '[^']+':\s*/, '')
    .replace(/^(?:Handoff)?Error:\s*/, '')
    .trim() || message;
}
