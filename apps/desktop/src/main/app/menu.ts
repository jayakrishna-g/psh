import { mkdir } from 'node:fs/promises';
import { app, Menu, shell, dialog } from 'electron';
import log from 'electron-log/main.js';
import { runtimeHomePaths } from '../runtime/runtime-paths.js';
import {
  DEFAULT_APP_MENU_STATE,
  DOCUMENTATION_URL,
  FEEDBACK_URL,
  type AppMenuState,
  type ViewMenuCommand,
} from '../../shared/app-menu.js';
import type { SettingsSection } from '../../shared/settings-sections.js';
import {
  desktopDiagnosticsDir,
  diagnosticsSupported,
  launchDesktopDiagnostics,
  type DiagnosticsScenario,
} from '../diagnostics/launch.js';

async function openFolder(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  const error = await shell.openPath(path);
  if (error) {
    log.warn(`[menu] failed to open folder ${path}: ${error}`);
  }
}

// The diagnostics live in the package: batch launchers beside the executable on
// Windows, shell scripts in the resources on macOS and Linux. The scenario names
// are the same everywhere; how each one is started is the launcher's business.
// Never claim they opened: a launcher can be missing from a development build, or
// from a package predating this feature.
const DIAGNOSTICS_LABELS: Record<DiagnosticsScenario, string> = {
  diagnose: 'Collect Diagnostics…',
  fix: 'Diagnose and Fix…',
  restart: 'Restart Cairnly Until It Reaches the Network…',
};

async function runDiagnostics(scenario: DiagnosticsScenario): Promise<void> {
  const result = await launchDesktopDiagnostics(scenario);
  if (result.ok) return;

  await dialog.showMessageBox({
    type: 'warning',
    title: 'Diagnostics',
    message: 'Cairnly could not open the diagnostics window.',
    detail: result.error ?? 'Unknown error',
    buttons: ['OK'],
  });
}

export type AppMenuActions = {
  /** Opens Settings, at `section` when given. */
  openSettings: (section?: SettingsSection) => void;
  checkForUpdates: () => Promise<void> | void;
  /** Hands a View command to the window, which owns what it acts on. */
  runViewCommand: (command: ViewMenuCommand) => void;
};

/**
 * The View menu: the window's everyday controls, each showing the shortcut the
 * user bound it to. The window owns those keys (Settings → Shortcuts), so on
 * Windows and Linux the menu only shows them; macOS always binds a shown
 * shortcut to its item, and the window runs a command once per press either way.
 */
function viewMenu(
  { openSettings, runViewCommand }: AppMenuActions,
  state: AppMenuState,
  isMac: boolean,
): Electron.MenuItemConstructorOptions {
  const command = (label: string, id: ViewMenuCommand): Electron.MenuItemConstructorOptions => {
    const accelerator = state.accelerators[id];
    return {
      label,
      ...(accelerator ? { accelerator, ...(isMac ? {} : { registerAccelerator: false }) } : {}),
      click: () => runViewCommand(id),
    };
  };
  const theme = (label: string, mode: AppMenuState['themeMode']): Electron.MenuItemConstructorOptions => ({
    label,
    type: 'radio',
    checked: state.themeMode === mode,
    click: () => runViewCommand(`theme.${mode}`),
  });
  return {
    label: 'View',
    submenu: [
      command('Command Palette…', 'palette.open'),
      command('Go to File…', 'palette.files'),
      command('Show All Commands', 'palette.commands'),
      { type: 'separator' },
      command('Toggle Sidebar', 'sidebar.toggle'),
      command('Toggle Terminal', 'terminal.toggle'),
      command('Toggle Source Control', 'git.toggle'),
      command('Toggle File Browser', 'files.toggle'),
      command('Toggle Side Panel', 'dock.toggle'),
      { type: 'separator' },
      {
        label: 'Theme',
        submenu: [theme('Light', 'light'), theme('Dark', 'dark'), theme('System', 'system')],
      },
      { type: 'separator' },
      { role: 'resetZoom' },
      // Ctrl+=, as VS Code and browsers take it: the role's own Plus needs Shift.
      { role: 'zoomIn', accelerator: 'CommandOrControl+=' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
      { type: 'separator' },
      {
        label: 'Appearance Settings…',
        click: () => openSettings('appearance'),
      },
    ],
  };
}

/**
 * The Settings menu: every section the Settings page lists, grouped and named
 * as it groups and names them, each opening the page at that section.
 */
function settingsMenu(openSettings: AppMenuActions['openSettings']): Electron.MenuItemConstructorOptions {
  const section = (label: string, id: SettingsSection): Electron.MenuItemConstructorOptions => ({
    label,
    click: () => openSettings(id),
  });
  return {
    label: 'Settings',
    submenu: [
      {
        label: 'Open Settings',
        // Ctrl+, as VS Code, and ⌘, on macOS.
        accelerator: 'CmdOrCtrl+,',
        click: () => openSettings(),
      },
      { type: 'separator' },
      section('Account', 'account'),
      section('Personalization', 'customization'),
      section('LLM', 'llms'),
      section('Appearance', 'appearance'),
      section('Pet', 'pet'),
      section('Terminal', 'terminal'),
      section('Shortcuts', 'shortcuts'),
      section('Recycle bin', 'recycle-bin'),
      { type: 'separator' },
      section('Personal memory', 'memory'),
      {
        label: 'Integrations',
        submenu: [
          section('MR Hub', 'integrations'),
        ],
      },
      {
        label: 'Runtime',
        submenu: [
          section('Runtime Manager', 'runtime-manager'),
          section('Logs', 'logs'),
          section('Storage', 'storage'),
        ],
      },
      { type: 'separator' },
      section('Experimental', 'experimental'),
      section('Advanced', 'advanced'),
    ],
  };
}

/**
 * The application menu: View, Settings and Help, the same on every platform.
 * The custom title bar shows them on Windows and Linux (TITLE_BAR_MENUS);
 * macOS also has the menus a Mac app carries: the app menu, Edit and Window,
 * each where the platform puts it. `state` is what the window last reported:
 * its theme mode and the user's shortcuts.
 */
export function buildAppMenu(actions: AppMenuActions, state: AppMenuState = DEFAULT_APP_MENU_STATE): Menu {
  const { openSettings, checkForUpdates } = actions;
  const isMac = process.platform === 'darwin';
  const hasDiagnostics = diagnosticsSupported();

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              {
                label: 'Check for Updates…',
                click: () => {
                  void checkForUpdates();
                },
              },
              { type: 'separator' as const },
              // Where a Mac user looks for it first; Settings → Open Settings
              // opens the same page, as it does on Windows.
              {
                label: 'Settings…',
                accelerator: 'Cmd+,',
                click: () => openSettings(),
              },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
          // Cut, copy, paste and undo reach a text field on macOS only through
          // these roles' key equivalents; Windows and Linux need no menu for them.
          {
            label: 'Edit',
            submenu: [
              { role: 'undo' as const },
              { role: 'redo' as const },
              { type: 'separator' as const },
              { role: 'cut' as const },
              { role: 'copy' as const },
              { role: 'paste' as const },
              { role: 'selectAll' as const },
            ],
          },
        ]
      : []),
    viewMenu(actions, state, isMac),
    settingsMenu(openSettings),
    ...(isMac
      ? [
          {
            label: 'Window',
            submenu: [
              { role: 'minimize' as const },
              { role: 'zoom' as const },
              // Cmd+W closes the active panel (panel-shortcuts.ts).
              { role: 'close' as const, accelerator: 'CmdOrCtrl+Shift+W' },
              { type: 'separator' as const },
              { role: 'front' as const },
            ],
          },
        ]
      : []),
    {
      label: 'Help',
      submenu: [
        // macOS exposes "About" and "Check for Updates…" in the standard app
        // menu (above). Windows/Linux have no such menu, so surface both here.
        // Windows has no native About dialog, so the `about` role renders the
        // options configured via `app.setAboutPanelOptions` (see identity.ts)
        // as a message box — that is the only place the desktop app version is
        // visible on Windows.
        ...(!isMac
          ? [
              { role: 'about' as const },
              { type: 'separator' as const },
              {
                label: 'Check for Updates…',
                click: () => {
                  void checkForUpdates();
                },
              },
              { type: 'separator' as const },
            ]
          : []),
        {
          label: 'Open Logs Folder',
          click: () => {
            void openFolder(runtimeHomePaths().logDir);
          },
        },
        {
          label: 'Open App Data Folder',
          click: () => {
            void openFolder(app.getPath('userData'));
          },
        },
        {
          label: 'Open Runtime Folder',
          click: () => {
            void openFolder(runtimeHomePaths().home);
          },
        },
        ...(hasDiagnostics
          ? [
              { type: 'separator' as const },
              {
                label: 'Diagnostics',
                submenu: [
                  {
                    label: DIAGNOSTICS_LABELS.diagnose,
                    click: () => {
                      void runDiagnostics('diagnose');
                    },
                  },
                  {
                    label: DIAGNOSTICS_LABELS.fix,
                    click: () => {
                      void runDiagnostics('fix');
                    },
                  },
                  {
                    label: DIAGNOSTICS_LABELS.restart,
                    click: () => {
                      void runDiagnostics('restart');
                    },
                  },
                  // Only meaningful once installed, and openFolder() would
                  // otherwise create the folder beside the dev Electron binary.
                  ...(app.isPackaged
                    ? [
                        { type: 'separator' as const },
                        {
                          label: 'Open Diagnostics Folder',
                          click: () => {
                            void openFolder(desktopDiagnosticsDir());
                          },
                        },
                      ]
                    : []),
                ],
              },
            ]
          : []),
        { type: 'separator' },
        {
          label: 'Report an Issue…',
          click: () => shell.openExternal(FEEDBACK_URL),
        },
        {
          label: 'Documentation',
          click: () => shell.openExternal(DOCUMENTATION_URL),
        },
        // Reloading the window and its developer tools are for development
        // builds; an installed app never shows them.
        ...(app.isPackaged
          ? []
          : [
              { type: 'separator' as const },
              {
                label: 'Developer',
                submenu: [
                  { role: 'reload' as const },
                  { role: 'forceReload' as const },
                  { role: 'toggleDevTools' as const },
                ],
              },
            ]),
      ],
    },
  ];

  return Menu.buildFromTemplate(template);
}
