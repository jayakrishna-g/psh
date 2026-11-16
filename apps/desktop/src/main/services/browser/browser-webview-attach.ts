import type { BrowserWindow } from 'electron';
import { CHAT_BROWSER_PARTITION } from '../../../shared/browser-surface-types.js';

/**
 * Pin the web preferences of every browser-tab `<webview>` the renderer attaches.
 *
 * A `<webview>`'s attributes are set by renderer code, so they are not trusted:
 * whatever it asked for, a browser-partition guest gets the same sandbox a
 * native browser view does, and no preload. Other partitions (the chat-mode
 * webview) are left as they were.
 */
export function hardenBrowserWebviews(win: BrowserWindow): void {
  win.webContents.on('will-attach-webview', (_event, webPreferences, params) => {
    if (params.partition !== CHAT_BROWSER_PARTITION) return;
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    // Same reason as the native view: a page's alert() must not block the app.
    webPreferences.disableDialogs = true;
  });
}
