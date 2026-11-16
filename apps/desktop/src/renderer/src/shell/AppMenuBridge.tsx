import { useEffect } from 'react';
import { VIEW_MENU_COMMANDS, type AppMenuState, type ViewMenuCommand } from '@shared/app-menu';
import {
  toggleActiveFiles,
  toggleActiveGit,
  toggleActiveTerminal,
  toggleActiveToolsPanel,
  toggleSidebar,
} from '@/chat-dock/dock-actions';
import { requestCommandPaletteOpen } from '@/features/command-palette/lib/palette-events';
import {
  claimShortcutAction,
  toAccelerator,
  useShortcuts,
  type ActionId,
  type ShortcutMap,
} from '@/features/settings/lib/shortcuts-store';
import { getElectronAPI } from '@/lib/rpc';
import { useSavedThemeMode } from '@/hooks/use-saved-theme-mode';
import { applyMode, type Mode } from '@/lib/themes';

/** Runs a View menu command as its keyboard shortcut would, once per press. */
export function runViewMenuCommand(command: ViewMenuCommand): void {
  switch (command) {
    case 'theme.light':
    case 'theme.dark':
    case 'theme.system':
      applyMode(command.slice('theme.'.length) as Mode);
      return;
  }
  if (!claimShortcutAction(command)) return;
  switch (command) {
    case 'palette.open':
      requestCommandPaletteOpen('', { toggle: true });
      return;
    case 'palette.files':
      requestCommandPaletteOpen('/');
      return;
    case 'palette.commands':
      requestCommandPaletteOpen('>');
      return;
    case 'sidebar.toggle':
      toggleSidebar();
      return;
    case 'terminal.toggle':
      toggleActiveTerminal();
      return;
    case 'git.toggle':
      toggleActiveGit();
      return;
    case 'files.toggle':
      toggleActiveFiles();
      return;
    case 'dock.toggle':
      toggleActiveToolsPanel();
  }
}

/** What the app menu shows: the theme mode, and the user's bound shortcuts. */
export function appMenuState(themeMode: Mode, shortcuts: ShortcutMap): AppMenuState {
  const accelerators: AppMenuState['accelerators'] = {};
  for (const command of VIEW_MENU_COMMANDS) {
    const binding = shortcuts[command as ActionId];
    const accelerator = binding ? toAccelerator(binding) : null;
    if (accelerator) accelerators[command] = accelerator;
  }
  return { themeMode, accelerators };
}

/**
 * Connects the app menu to this window: runs its View commands here, and keeps
 * it told of the theme mode (for its checkmark) and the shortcuts it shows.
 */
export function AppMenuBridge() {
  const shortcuts = useShortcuts();
  const themeMode = useSavedThemeMode();

  // Optional calls: a window reloaded onto an older preload (a dev reload,
  // before the app restarts) simply goes without the menu bridge.
  useEffect(() => {
    getElectronAPI().setAppMenuState?.(appMenuState(themeMode, shortcuts));
  }, [shortcuts, themeMode]);

  useEffect(() => getElectronAPI().onAppMenuCommand?.(runViewMenuCommand), []);

  return null;
}
