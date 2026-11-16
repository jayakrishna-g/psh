import {
  BrowserWindow,
  desktopCapturer,
  shell,
  systemPreferences,
} from 'electron';
import log from 'electron-log/main.js';

import { AppShotService } from './AppShotService.js';

export function createDesktopAppShotService(): AppShotService {
  return new AppShotService({
    platform: process.platform,
    environment: process.env,
    getSources: (options) => desktopCapturer.getSources(options),
    getOwnSourceIds: () => BrowserWindow.getAllWindows()
      .filter((window) => !window.isDestroyed())
      .map((window) => window.getMediaSourceId()),
    getScreenAccessStatus: process.platform === 'darwin'
      ? () => systemPreferences.getMediaAccessStatus('screen')
      : undefined,
    openScreenRecordingSettings: process.platform === 'darwin'
      ? () => shell.openExternal(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      )
      : undefined,
    logger: log,
  });
}

export { AppShotService } from './AppShotService.js';
