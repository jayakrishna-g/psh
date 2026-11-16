import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { SpaceManager } from '../spaces/space-manager.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import type { ForceRestartSpaceRequest, SpaceLifecycleRequest, SpaceAppearanceMigration } from '../../shared/space-types.js';

export function registerSpacesIpc(spaceManager: SpaceManager, orchestrator: Orchestrator): void {
  ipcMain.handle(IPC.createSshSpace, (_event, request: unknown) => {
    if (!orchestrator.isSshAvailable()) throw new Error('Local runtime must be authenticated before adding SSH Spaces.');
    return spaceManager.createSshSpace(request);
  });
  ipcMain.handle(IPC.updateSpacePreferences, (_event, request: unknown) => {
    if (!request || typeof request !== 'object' || typeof (request as { spaceId?: unknown }).spaceId !== 'string') {
      throw new Error('A valid Space id is required.');
    }
    const input = request as { spaceId: string; preferences?: unknown };
    return spaceManager.updatePreferences(input.spaceId, input.preferences);
  });
  ipcMain.handle(IPC.listSpaces, (_event, appearance?: SpaceAppearanceMigration) => spaceManager.getSnapshot(appearance));
  const assertRuntimeReady = () => {
    if (!orchestrator.isSshAvailable()) throw new Error('Local runtime must be authenticated before connecting SSH Spaces.');
  };
  const connectionRequest = (request: unknown, requireRuntimeReady = true): string => {
    if (
      !request
      || typeof request !== 'object'
      || typeof (request as { spaceId?: unknown }).spaceId !== 'string'
    ) {
      throw new Error('A valid Space id is required.');
    }
    const spaceId = (request as { spaceId: string }).spaceId;
    if (requireRuntimeReady && spaceManager.getSnapshot().spaces.find((space) => space.id === spaceId)?.kind === 'ssh') {
      assertRuntimeReady();
    }
    return spaceId;
  };
  // Selection is not connection authority: an unavailable machine remains the
  // owner of its restored route, with an error/retry instead of a local fallback.
  ipcMain.handle(IPC.activateSpace, (_event, request: unknown) => spaceManager.activate(connectionRequest(request, false), assertRuntimeReady));
  ipcMain.handle(IPC.connectSpace, (_event, request: unknown) => spaceManager.connect(connectionRequest(request)));
  const lifecycleRequest = (request: unknown): SpaceLifecycleRequest => {
    if (!request || typeof request !== 'object' || typeof (request as SpaceLifecycleRequest).spaceId !== 'string') {
      throw new Error('A valid Space id is required.');
    }
    const input = request as SpaceLifecycleRequest;
    if (typeof input.accountId !== 'string' || !input.accountId.trim() || !Number.isSafeInteger(input.generation) || input.generation < 0) {
      throw new Error('Space changes require the observed account and connection generation.');
    }
    return input;
  };
  // Disconnect/remove remain available even when SSH is disabled or offline.
  ipcMain.handle(IPC.disconnectSpace, (_event, request: unknown) => spaceManager.disconnect(lifecycleRequest(request)));
  ipcMain.handle(IPC.removeSpace, (_event, request: unknown) => spaceManager.remove(lifecycleRequest(request)));
  ipcMain.handle(IPC.forceRestartSpace, (_event, request: unknown) => {
    connectionRequest(request);
    const input = request as Partial<ForceRestartSpaceRequest>;
    if (typeof input.accountId !== 'string' || !input.accountId.trim()
      || typeof input.forceStopId !== 'string' || !input.forceStopId.trim()
      || !Number.isSafeInteger(input.generation) || (input.generation as number) < 0) {
      throw new Error('Force stop requires the confirmed account and connection generation.');
    }
    return spaceManager.forceRestart(input as ForceRestartSpaceRequest);
  });
}
