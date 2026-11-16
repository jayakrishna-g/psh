import { ipcMain, Menu } from 'electron';
import { DEFAULT_APP_MENU_STATE, parseAppMenuState, type AppMenuState } from '../../shared/app-menu.js';
import { IPC } from '../../shared/channels.js';
import { buildAppMenu, type AppMenuActions } from './menu.js';

/**
 * Sets the application menu and keeps it in step with the window, which owns
 * the theme mode (the View menu's checkmark) and the user's shortcuts (what
 * its items show): each report the window sends rebuilds the menu.
 */
export function installAppMenu(actions: AppMenuActions): void {
  let state: AppMenuState = DEFAULT_APP_MENU_STATE;
  const apply = () => Menu.setApplicationMenu(buildAppMenu(actions, state));
  apply();
  ipcMain.on(IPC.appMenuState, (_event, raw: unknown) => {
    const next = parseAppMenuState(raw);
    if (!next || JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    apply();
  });
}
