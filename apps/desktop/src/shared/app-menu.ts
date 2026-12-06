/**
 * The app menus the custom title bar (Windows, Linux) shows, in order. Each
 * opens the application menu's submenu of the same label (main/app/menu.ts).
 */
export const TITLE_BAR_MENUS = ['View', 'Settings', 'Help'] as const;

export type TitleBarMenu = (typeof TITLE_BAR_MENUS)[number];

/** The project's public source repository. */
export const REPOSITORY_URL = 'https://github.com/cairnly-app/cairnly';

/** Where Feedback & Issues and Help → Report an Issue… send people. */
export const FEEDBACK_URL = `${REPOSITORY_URL}/issues`;

/** Where Help → Documentation sends people. */
export const DOCUMENTATION_URL = `${REPOSITORY_URL}#readme`;

/**
 * What the View menu asks the window to do. The window runs them as it runs
 * the keyboard shortcuts of the same names (Settings → Shortcuts).
 */
export const VIEW_MENU_COMMANDS = [
  'palette.open',
  'palette.files',
  'palette.commands',
  'sidebar.toggle',
  'terminal.toggle',
  'git.toggle',
  'files.toggle',
  'dock.toggle',
  'theme.light',
  'theme.dark',
  'theme.system',
] as const;

export type ViewMenuCommand = (typeof VIEW_MENU_COMMANDS)[number];

export type ThemeModeChoice = 'light' | 'dark' | 'system';

/**
 * What the window tells the menu: the theme mode it is in, and each command's
 * shortcut as the user has bound it, written as an Electron accelerator.
 */
export type AppMenuState = {
  themeMode: ThemeModeChoice;
  accelerators: Partial<Record<ViewMenuCommand, string>>;
};

export const DEFAULT_APP_MENU_STATE: AppMenuState = { themeMode: 'system', accelerators: {} };

const COMMAND_SET: ReadonlySet<string> = new Set(VIEW_MENU_COMMANDS);

export function isViewMenuCommand(value: unknown): value is ViewMenuCommand {
  return typeof value === 'string' && COMMAND_SET.has(value);
}

// Modifiers, then one key: a letter, digit, punctuation or a named key.
const ACCELERATOR = /^(?:(?:Command|Control|Alt|Shift|Super)\+){0,4}(?:[A-Z0-9]|[`\-=[\]\;',./]|Left|Right|Up|Down|Tab|Space|Enter|Escape|Backspace|Delete|F(?:[1-9]|1[0-9]|2[0-4]))$/;

/** Reads a menu state sent from the window, keeping only what checks out. */
export function parseAppMenuState(value: unknown): AppMenuState | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { themeMode?: unknown; accelerators?: unknown };
  if (raw.themeMode !== 'light' && raw.themeMode !== 'dark' && raw.themeMode !== 'system') return null;
  const accelerators: AppMenuState['accelerators'] = {};
  if (raw.accelerators && typeof raw.accelerators === 'object') {
    for (const [command, accelerator] of Object.entries(raw.accelerators)) {
      if (isViewMenuCommand(command) && typeof accelerator === 'string' && ACCELERATOR.test(accelerator)) {
        accelerators[command] = accelerator;
      }
    }
  }
  return { themeMode: raw.themeMode, accelerators };
}
