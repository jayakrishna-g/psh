import { app } from 'electron';
import { isAbsolute, join } from 'node:path';
import type { AutostartStatus } from '../../shared/runtime-host-types.js';
import { createLinuxAutostartController } from './autostart-linux.js';

export { buildLinuxDesktopEntry, createLinuxAutostartController } from './autostart-linux.js';

const BACKGROUND_ARG = '--background';

export type AutostartController = {
  status(): Promise<AutostartStatus>;
  setEnabled(enabled: boolean): Promise<AutostartStatus>;
};

export type AutostartControllerOptions = {
  appId: string;
  appName: string;
  executablePath?: string;
  platform?: NodeJS.Platform;
  xdgConfigHome?: string;
};

/** Only repair an entry the user has left enabled in their OS settings. */
export async function refreshAutostartRegistration(
  controller: AutostartController,
  versionChanged: boolean,
): Promise<void> {
  const status = await controller.status();
  if (status.pathMismatch || (status.enabled && versionChanged)) {
    const refreshed = await controller.setEnabled(true);
    if (!refreshed.enabled && !refreshed.requiresApproval) {
      throw new Error(refreshed.detail ?? 'Start at login registration did not take effect.');
    }
  }
}

export function createAutostartController(
  options: AutostartControllerOptions,
): AutostartController {
  if (!app.isPackaged) {
    return unsupportedController('Start at login is available in packaged builds only.');
  }
  const platform = options.platform ?? process.platform;
  // AppImage's process.execPath lives in a temporary mounted image. APPIMAGE
  // names the durable launcher that is still present at the next login.
  const appImage = platform === 'linux' ? process.env.APPIMAGE : undefined;
  const executablePath = options.executablePath
    ?? (appImage && isAbsolute(appImage) ? appImage : process.execPath);

  if (platform === 'linux') {
    const configHome = options.xdgConfigHome
      ?? process.env.XDG_CONFIG_HOME
      ?? join(app.getPath('home'), '.config');
    const desktopFile = join(configHome, 'autostart', `${sanitizeDesktopId(options.appId)}.desktop`);
    return createLinuxAutostartController({
      appName: options.appName,
      desktopFile,
      executablePath,
    });
  }

  if (platform !== 'darwin' && platform !== 'win32') {
    return unsupportedController(`Unsupported platform: ${platform}`);
  }

  const loginOptions: Electron.LoginItemSettingsOptions = platform === 'win32'
    ? { path: executablePath, args: [BACKGROUND_ARG] }
    : { type: 'mainAppService' };

  return {
    async status() {
      const settings = app.getLoginItemSettings(loginOptions);
      const requiresApproval = platform === 'darwin' && settings.status === 'requires-approval';
      const registered = settings.openAtLogin || requiresApproval;
      let enabled = settings.openAtLogin && !requiresApproval;
      let pathMismatch = false;
      if (platform === 'win32') {
        const ownItem = settings.launchItems.find((item) => item.name === options.appId);
        const ownItemEnabled = ownItem?.enabled ?? settings.openAtLogin;
        const ownItemPathMatches = ownItem == null
          || ownItem.path.toLocaleLowerCase() === executablePath.toLocaleLowerCase();
        const ownItemArgsMatch = ownItem == null
          || (ownItem.args.length === 1 && ownItem.args[0] === BACKGROUND_ARG);
        pathMismatch = ownItemEnabled && (!ownItemPathMatches || !ownItemArgsMatch);
        enabled = ownItemEnabled
          && !pathMismatch
          && (settings.openAtLogin || settings.executableWillLaunchAtLogin);
        return {
          supported: true,
          registered: Boolean(ownItem) || settings.openAtLogin,
          enabled,
          requiresApproval: false,
          pathMismatch,
          detail: ownItemEnabled
            ? pathMismatch
              ? 'The startup entry points to a different executable.'
              : null
            : 'Startup is disabled in system settings.',
        };
      }
      return {
        supported: true,
        registered,
        enabled,
        requiresApproval,
        pathMismatch,
        detail: requiresApproval ? 'Startup requires approval in system settings.' : null,
      };
    },

    async setEnabled(enabled) {
      if (platform === 'win32') {
        app.setLoginItemSettings({
          openAtLogin: enabled,
          enabled,
          name: options.appId,
          path: executablePath,
          args: [BACKGROUND_ARG],
        });
      } else {
        app.setLoginItemSettings({
          openAtLogin: enabled,
          type: 'mainAppService',
        });
      }
      return await this.status();
    },
  };
}

function sanitizeDesktopId(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, '-');
}

function unsupportedStatus(detail: string): AutostartStatus {
  return {
    supported: false,
    registered: false,
    enabled: false,
    requiresApproval: false,
    pathMismatch: false,
    detail,
  };
}

function unsupportedController(detail: string): AutostartController {
  return {
    async status() {
      return unsupportedStatus(detail);
    },
    async setEnabled() {
      return unsupportedStatus(detail);
    },
  };
}
