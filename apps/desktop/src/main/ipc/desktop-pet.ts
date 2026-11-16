import { app, dialog, ipcMain, type BrowserWindow, type WebContents } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { DesktopPetWindowController } from '../app/desktop-pet-window.js';
import type { GhostModeController } from '../app/ghost-mode.js';
import { codexPetPaths, importCodexPetFolder, importCodexPetZip, listCodexPets, loadCodexPetAsset } from '../app/codex-pets.js';

export function registerDesktopPetIpc(controller: DesktopPetWindowController, ghost: GhostModeController,
  getMainWindow: () => BrowserWindow | null): void {
  const allowed = (sender: WebContents) => sender === getMainWindow()?.webContents
    || sender === controller.getWindow()?.webContents;
  const paths = () => codexPetPaths(app.getPath('userData'));
  ipcMain.handle(IPC.desktopPetListCodexPets, (event) => {
    if (!allowed(event.sender)) return [];
    return listCodexPets(paths());
  });
  ipcMain.handle(IPC.desktopPetLoadCodexPet, (event, key: unknown) => {
    if (!allowed(event.sender) || typeof key !== 'string') throw new Error('Invalid pet request');
    return loadCodexPetAsset(paths(), key);
  });
  ipcMain.handle(IPC.desktopPetImportCodexPet, async (event, kind: unknown) => {
    if (event.sender !== getMainWindow()?.webContents || (kind !== 'zip' && kind !== 'folder')) {
      throw new Error('Invalid pet import request');
    }
    const result = await dialog.showOpenDialog(getMainWindow()!, kind === 'zip'
      ? { properties: ['openFile'], filters: [{ name: 'Codex pet packages', extensions: ['zip'] }] }
      : { properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0] || event.sender !== getMainWindow()?.webContents) return null;
    return kind === 'zip'
      ? importCodexPetZip(paths(), result.filePaths[0])
      : importCodexPetFolder(paths(), result.filePaths[0]);
  });
  ipcMain.handle(IPC.desktopPetGetPanel, (event) => controller.getPanelFromRenderer(event.sender));
  ipcMain.handle(IPC.desktopPetSetPanel, (event, panel: unknown) => {
    // Validate ownership before switching away from the conversation.
    return controller.prepareChatFromRenderer(event.sender, async () => {
      if (panel !== null && panel !== 'chat' && panel !== 'notifications' && panel !== 'catch-up' && panel !== 'app-shot') return false;
      if (panel !== null) ghost.suspendChat();
      return controller.setPanelFromRenderer(event.sender, panel);
    }).then(Boolean);
  });
  ipcMain.handle(IPC.desktopPetSubmitPrompt, (event, text: unknown) =>
    controller.prepareChatFromRenderer(event.sender, () => ghost.submitFromPet(text)).then(Boolean));
  ipcMain.handle(IPC.desktopPetOpenNotification, (event, request: unknown) =>
    controller.openNotificationFromRenderer(event.sender, request));
  ipcMain.handle(IPC.desktopPetOpenGhost, (event, view: unknown) => {
    if (view !== 'chat' && view !== 'catch-up') return false;
    return controller.prepareChatFromRenderer(event.sender, () => ghost.openFromPet(view)).then(Boolean);
  });
  ipcMain.handle(IPC.desktopPetSetVisible, (event, enabled: unknown, displayMode: unknown) =>
    controller.setVisibleFromRenderer(event.sender, enabled, displayMode));
  ipcMain.handle(IPC.desktopPetGetActivity, (event) =>
    controller.getActivityFromRenderer(event.sender));
  ipcMain.on(IPC.desktopPetPublishActivity, (event, activity: unknown) => {
    controller.publishActivityFromRenderer(event.sender, activity);
  });
  ipcMain.on(IPC.desktopPetPublishStreamActivity, (event, activity: unknown) => {
    if (event.sender.isDestroyed() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return;
    const snapshot = ghost.getSnapshot();
    controller.publishStreamActivityFromRenderer(event.sender, activity,
      snapshot.status === 'ready' ? snapshot.invocation : null);
  });
  ipcMain.on(IPC.desktopPetDrag, (event, phase: unknown) => {
    controller.dragFromRenderer(event.sender, phase);
  });
  ipcMain.on(IPC.desktopPetMoveBy, (event, step: unknown) => {
    controller.moveByFromRenderer(event.sender, step);
  });
  ipcMain.handle(IPC.desktopPetShowMenu, (event, request: unknown) =>
    controller.showMenuFromRenderer(event.sender, request));
  ipcMain.handle(IPC.desktopPetResetPosition, (event) => controller.resetPositionFromRenderer(event.sender));
}
