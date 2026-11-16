import { BrowserWindow, Menu, ipcMain } from 'electron';
import { TITLE_BAR_MENUS } from '../../shared/app-menu.js';
import { IPC } from '../../shared/channels.js';

const MENU_LABELS: ReadonlySet<string> = new Set(TITLE_BAR_MENUS);

function windowFromEvent(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender);
}

export function registerWindowControlsIpc(): void {
  ipcMain.handle(IPC.windowMinimize, (event) => {
    windowFromEvent(event)?.minimize();
  });

  ipcMain.handle(IPC.windowToggleMaximize, (event) => {
    const win = windowFromEvent(event);
    if (!win) return;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });

  ipcMain.handle(IPC.windowClose, (event) => {
    windowFromEvent(event)?.close();
  });

  ipcMain.handle(IPC.windowIsMaximized, (event) => windowFromEvent(event)?.isMaximized() ?? false);

  ipcMain.handle(
    IPC.windowShowMenu,
    (event, payload: { label?: unknown; x?: unknown; y?: unknown }) => {
      const win = windowFromEvent(event);
      const label = typeof payload?.label === 'string' ? payload.label : '';
      if (!win || !MENU_LABELS.has(label)) return;

      const submenu = Menu.getApplicationMenu()
        ?.items.find((item) => item.label.replace(/&/g, '') === label)
        ?.submenu;
      if (!submenu) return;

      const x = typeof payload.x === 'number' ? Math.round(payload.x) : undefined;
      const y = typeof payload.y === 'number' ? Math.round(payload.y) : undefined;
      submenu.popup({ window: win, x, y });
    },
  );
}

/**
 * Push maximize/unmaximize transitions to a window's renderer so the custom
 * title bar can reflect the live state (Maximize ⇄ Restore). Call once per
 * window after creation.
 */
export function wireWindowMaximizeState(win: BrowserWindow): void {
  const send = () => {
    if (win.isDestroyed()) return;
    win.webContents.send(IPC.windowMaximizedChanged, win.isMaximized());
  };
  win.on('maximize', send);
  win.on('unmaximize', send);
}
