import {
  dialog,
  ipcMain,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { IPC } from '../../shared/channels.js';
import type { BrowserImportRequest } from '../../shared/browser-import-types.js';
import type { BrowserImportService } from '../services/browser/BrowserImportService.js';

async function chooseFile(window: BrowserWindow): Promise<string | null> {
  const result = await dialog.showOpenDialog(window, {
    title: 'Import browsing data',
    properties: ['openFile'],
    filters: [
      {
        name: 'Bookmarks and history',
        extensions: ['html', 'htm', 'json', 'csv', 'sqlite', 'db'],
      },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

export function registerBrowserImportIpc(
  importer: BrowserImportService,
  getWindow: () => BrowserWindow | null,
  pickFile: (window: BrowserWindow) => Promise<string | null> = chooseFile,
): void {
  const owners = new WeakSet<WebContents>();
  const owner = (event: IpcMainInvokeEvent): BrowserWindow => {
    const window = getWindow();
    if (
      !window ||
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw new Error(
        'Browsing-data import is only available from the main app window.',
      );
    if (!owners.has(event.sender)) {
      owners.add(event.sender);
      const id = event.sender.id;
      event.sender.once('destroyed', () => importer.releaseOwner(id));
    }
    return window;
  };
  const token = (value: unknown): string => {
    if (typeof value !== 'string' || value.length > 80)
      throw new Error('Choose a valid import preview.');
    return value;
  };
  ipcMain.handle(IPC.browserImportProfiles, (event) => {
    owner(event);
    return importer.profiles();
  });
  ipcMain.handle(
    IPC.browserImportPrepare,
    async (event, request: BrowserImportRequest) => {
      const window = owner(event);
      const ownerId = window.webContents.id;
      if (
        !request ||
        !['file', 'profile'].includes(request.source) ||
        typeof request.bookmarks !== 'boolean' ||
        typeof request.history !== 'boolean' ||
        (!request.bookmarks && !request.history)
      )
        throw new Error('Select bookmarks, history, or both to import.');
      let preview;
      if (request.source === 'profile') {
        if (
          typeof request.profileId !== 'string' ||
          request.profileId.length > 128
        )
          throw new Error('Choose an available browser profile.');
        preview = await importer.prepareProfile(ownerId, request);
      } else {
        // The main-owned picker supplies the path; renderer requests carry no filesystem authority.
        const path = await pickFile(window);
        owner(event);
        if (!path) return null;
        preview = await importer.prepareFile(ownerId, path, request);
      }
      try {
        owner(event);
      } catch (error) {
        importer.cancel(ownerId, preview.token);
        throw error;
      }
      return preview;
    },
  );
  ipcMain.handle(IPC.browserImportApply, (event, value: unknown) => {
    const window = owner(event);
    return importer.apply(window.webContents.id, token(value));
  });
  ipcMain.handle(IPC.browserImportCancel, (event, value: unknown) => {
    const window = owner(event);
    importer.cancel(window.webContents.id, token(value));
  });
}
