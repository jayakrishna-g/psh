import { app, BrowserWindow, shell } from 'electron';
import { join } from 'node:path';
import windowStateKeeper from 'electron-window-state';
import { variant } from 'cairnly-runtime-bindings/node';
import { ptyManager } from '../pty/pty-manager.js';
import { wireWindowMaximizeState } from '../ipc/window-controls.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import { IPC } from '../../shared/channels.js';
import { logRendererProblems } from './logging.js';
import { hardenBrowserWebviews } from '../services/browser/browser-webview-attach.js';
import {
  isCloseActivePanelShortcut,
  isOpenNewPanelShortcut,
} from './panel-shortcuts.js';

export function createMainWindow(orchestrator: Orchestrator, backgroundColor = '#0a0a0a'): BrowserWindow {
  const isMac = process.platform === 'darwin';
  const forceCustomTitleBar = process.env.CAIRNLY_FORCE_CUSTOM_TITLEBAR === '1';
  const useNativeFrame = isMac && !forceCustomTitleBar;
  // electron-window-state: auto-persists window position, size, maximize state
  const windowState = windowStateKeeper({
    defaultWidth: 1200,
    defaultHeight: 800,
  });

  const mainWindow = new BrowserWindow({
    x: windowState.x,
    y: windowState.y,
    width: windowState.width,
    height: windowState.height,
    minWidth: 800,
    minHeight: 600,
    title: variant.appName,
    frame: useNativeFrame,
    titleBarStyle: useNativeFrame ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 10 },
    backgroundColor,
    show: false,
    webPreferences: {
      preload: join(app.getAppPath(), 'out', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Required by the chat-mode webview (`ChatWebview`), and by the browser
      // panel when it runs on <webview> (`CAIRNLY_BROWSER_WEBVIEW=1`) rather than
      // its default native WebContentsView.
      webviewTag: true,
      // Enable Chromium's built-in PDF viewer so the file viewer can render
      // `<iframe src="cairnly-file://…pdf">` inline instead of triggering a download.
      plugins: true,
    },
  });

  windowState.manage(mainWindow);
  wireWindowMaximizeState(mainWindow);
  logRendererProblems(mainWindow, 'main');
  hardenBrowserWebviews(mainWindow);
  orchestrator.setWindow(mainWindow);

  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
    mainWindow.setTitle(variant.appName);
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('close', () => {
    // Kill all PTY processes BEFORE the window is destroyed to avoid
    // "Object has been destroyed" errors from callbacks on a dead webContents.
    ptyManager.killAll();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Electron's native Close Window role normally owns Cmd/Ctrl+W. Capture it
  // before menu accelerators or Chromium can close the BrowserWindow and let
  // the renderer dispose the active Dockview panel through its normal path.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (isCloseActivePanelShortcut(input)) {
      event.preventDefault();
      mainWindow.webContents.send(IPC.closeActivePanel);
      return;
    }
    if (isOpenNewPanelShortcut(input)) {
      event.preventDefault();
      mainWindow.webContents.send(IPC.openNewPanel);
    }
  });

  return mainWindow;
}

export function loadMainWindow(mainWindow: BrowserWindow): void {
  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(app.getAppPath(), 'out', 'renderer', 'index.html'));
  }
}
