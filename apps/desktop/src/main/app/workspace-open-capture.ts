import { app } from 'electron';
import {
  bufferWorkspaceOpenEvents,
  type EarlyWorkspaceOpenEvent,
  type WorkspaceOpenEventSource,
} from './workspace-open-event-buffer.js';

export type { EarlyWorkspaceOpenEvent } from './workspace-open-event-buffer.js';

/**
 * macOS can deliver `open-url` and `open-file` before Electron is ready. Start
 * buffering them before any top-level startup await, then hand them to the
 * fully wired lifecycle without losing the launch request.
 */
export function captureEarlyWorkspaceOpenEvents(workspaceUrlScheme: string): {
  stop(): EarlyWorkspaceOpenEvent[];
} {
  return bufferWorkspaceOpenEvents(app as unknown as WorkspaceOpenEventSource, workspaceUrlScheme);
}
