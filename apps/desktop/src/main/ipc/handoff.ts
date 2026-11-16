import { ipcMain, type BrowserWindow } from 'electron';
import type Store from 'electron-store';

import { IPC } from '../../shared/channels.js';
import type { DesktopStoreSchema } from '../config/store.js';
import { HandoffService } from '../services/handoff/handoff-service.js';
import { parseCancelRequest, parsePreflightRequest, parseStartRequest } from '../services/handoff/requests.js';
import type { SpaceManager } from '../spaces/space-manager.js';
import type { SSHService } from '../ssh/service.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';

export function registerHandoffIpc(deps: {
  orchestrator: Orchestrator;
  sshService: SSHService;
  spaceManager: SpaceManager;
  store: Store<DesktopStoreSchema>;
  getWindow: () => BrowserWindow | null;
}): HandoffService {
  const service = new HandoffService({
    spaces: deps.spaceManager,
    workspaces: () => deps.store.get('workspaces'),
    orchestrator: deps.orchestrator,
    ssh: deps.sshService,
  });
  service.on('progress', (progress) => {
    const window = deps.getWindow();
    if (window && !window.isDestroyed()) window.webContents.send(IPC.handoffProgress, progress);
  });
  ipcMain.handle(IPC.handoffPreflight, (_event, payload: unknown) => {
    return service.preflight(parsePreflightRequest(payload));
  });
  ipcMain.handle(IPC.handoffStart, (_event, payload: unknown) => {
    return service.start(parseStartRequest(payload));
  });
  ipcMain.handle(IPC.handoffCancel, (_event, payload: unknown) => {
    return service.cancel(parseCancelRequest(payload));
  });
  return service;
}
