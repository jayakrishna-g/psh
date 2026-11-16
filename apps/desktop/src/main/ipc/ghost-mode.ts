import { ipcMain } from 'electron';
import type { GhostModeController } from '../app/ghost-mode.js';
import { IPC } from '../../shared/channels.js';

type GhostModeIpcDeps = {
  openChatInDesktop: (workspaceId: string, chatId: string) => void;
};

export function registerGhostModeIpc(
  controller: GhostModeController,
  deps: GhostModeIpcDeps,
): void {
  ipcMain.handle(IPC.ensureNoProjectWorkspace, () => controller.ensureNoProjectWorkspace());
  ipcMain.handle(IPC.ghostModeGetShortcut, () => controller.getShortcutSettings());
  ipcMain.handle(IPC.ghostModeSetShortcut, (_event, request: unknown) => {
    const accelerator = request && typeof request === 'object'
      ? (request as { accelerator?: unknown }).accelerator
      : null;
    if (typeof accelerator !== 'string') throw new Error('A shortcut is required.');
    return controller.setShortcut(accelerator);
  });
  ipcMain.handle(IPC.ghostModeGetSnapshot, () => controller.getSnapshot());
  ipcMain.handle(IPC.ghostModeInvoke, () => { controller.invoke(); });
  ipcMain.handle(IPC.ghostModeCreateFreshChat, () => { controller.createFreshChat(); });
  ipcMain.handle(IPC.ghostModeClaimSubmission, (event, id: unknown) => controller.claimSubmissionFromRenderer(event.sender, id));
  ipcMain.handle(IPC.ghostModeHide, () => { controller.hide(); });
  ipcMain.on(IPC.ghostModeResize, (event, request: unknown) => {
    controller.resizeFromRenderer(event.sender, request);
  });
  ipcMain.handle(IPC.ghostModeSelectChat, (event, request: unknown) =>
    controller.selectChatFromRenderer(event.sender, request));
  ipcMain.handle(IPC.ghostModeContinueInDesktop, (event) =>
    controller.continueInDesktopFromRenderer(event.sender, deps.openChatInDesktop));
}
