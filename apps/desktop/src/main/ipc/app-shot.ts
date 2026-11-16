import {
  ipcMain,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron';

import { IPC } from '../../shared/channels.js';
import type {
  AppShotCaptureRequest,
  AppShotResult,
} from '../../shared/app-shot-types.js';
import type { AppShotService } from '../services/app-shot/index.js';

function sourceIdFromRequest(request: unknown): string {
  if (!request || typeof request !== 'object' || !('sourceId' in request))
    return '';
  return typeof request.sourceId === 'string' ? request.sourceId : '';
}

type AppShotIpcDeps = {
  getMainWindow: () => BrowserWindow | null;
  getPetWindow: () => BrowserWindow | null;
  getUserId: () => string | null;
  onUserChanged: (callback: () => void) => () => void;
};

export function registerAppShotIpc(
  service: AppShotService,
  deps: AppShotIpcDeps,
): () => void {
  let disposed = false;
  let epoch = 0;
  const owned = (event: IpcMainInvokeEvent) =>
    !disposed &&
    Boolean(deps.getUserId()) &&
    !event.sender.isDestroyed() &&
    event.senderFrame === event.sender.mainFrame &&
    [deps.getMainWindow(), deps.getPetWindow()].some(
      (win) => win && !win.isDestroyed() && win.webContents === event.sender,
    );
  const cancelled = (): AppShotResult => ({ status: 'cancelled' });
  const unsubscribe = deps.onUserChanged(() => {
    epoch += 1;
  });
  const forOwner = async (
    event: IpcMainInvokeEvent,
    operation: () => Promise<AppShotResult>,
  ) => {
    if (!owned(event)) return cancelled();
    const generation = epoch;
    const result = await operation();
    return generation === epoch && owned(event) ? result : cancelled();
  };
  ipcMain.handle(IPC.appShotOpenPicker, (event) =>
    forOwner(event, () => service.openPicker()),
  );
  ipcMain.handle(
    IPC.appShotCaptureSource,
    (event, request: AppShotCaptureRequest) =>
      forOwner(event, () =>
        service.captureSource(sourceIdFromRequest(request)),
      ),
  );
  ipcMain.handle(IPC.appShotOpenScreenRecordingSettings, (event) =>
    owned(event) ? service.openScreenRecordingSettings() : { status: 'failed' },
  );
  return () => {
    disposed = true;
    unsubscribe();
  };
}
