import { BrowserWindow, ipcMain, nativeTheme } from 'electron';
import type Store from 'electron-store';
import type { DesktopStoreSchema } from '../config/store.js';
import { IPC } from '../../shared/channels.js';
import { parseWindowThemeState } from '../../shared/window-theme.js';

const FALLBACK_BACKGROUND = '#0a0a0a';

// Windows that paint their own surfaces over a see-through native window, such
// as the Pet. Electron reports a transparent background without its alpha
// ("#000000"), so the colour itself can't tell them apart from a black one.
const transparentWindows = new WeakSet<BrowserWindow>();

/** Keeps `window`'s native background transparent when the theme changes. */
export function keepWindowTransparent(window: BrowserWindow): void {
  transparentWindows.add(window);
}

/** The colour a new window paints first: the theme's, as last reported. */
export function windowBackground(store: Store<DesktopStoreSchema>): string {
  return store.get('windowTheme')?.background ?? FALLBACK_BACKGROUND;
}

/**
 * Follows the renderer's theme: the native appearance, every window's
 * background, and the stored copy the next launch opens with. The stored
 * source is applied at once, before any window exists.
 */
export function installWindowTheme(store: Store<DesktopStoreSchema>): void {
  const stored = store.get('windowTheme');
  if (stored) nativeTheme.themeSource = stored.source;
  ipcMain.on(IPC.windowTheme, (_event, raw: unknown) => {
    const next = parseWindowThemeState(raw);
    if (!next) return;
    nativeTheme.themeSource = next.source;
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !transparentWindows.has(window)) window.setBackgroundColor(next.background);
    }
    const current = store.get('windowTheme');
    if (current?.source !== next.source || current?.background !== next.background) store.set('windowTheme', next);
  });
}
