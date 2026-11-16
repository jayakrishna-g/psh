import { Notification, app, ipcMain, type BrowserWindow } from 'electron';
import log from 'electron-log/main.js';

import { IPC } from '../../shared/channels.js';
import type { NotificationEvent } from '../../shared/notification-events.js';
import type { RouteService } from '../services/route/index.js';
import { createNativeNotificationService } from './notification-service.js';

type NotificationIpcDeps = {
  getWindow: () => BrowserWindow | null;
  ensureWindow: () => BrowserWindow | null;
  routeService: RouteService;
};

const TASKBAR_FLASH_DURATION_MS = 3_000;

export function registerNotificationIpc({
  getWindow,
  ensureWindow,
  routeService,
}: NotificationIpcDeps): void {
  let stopActiveAttention: (() => void) | null = null;

  const requestTaskbarAttention = (
    win: BrowserWindow,
    details: {
      eventType: NotificationEvent['type'];
      eventId: string;
      workspaceId: string | null;
      /** null for task-lifecycle notifications, which have no chat. */
      chatId: string | null;
    },
  ): void => {
    if (stopActiveAttention) {
      log.info('[notifications] coalesced taskbar attention request', details);
      return;
    }

    try {
      if (process.platform === 'darwin' && app.dock) {
        const bounceId = app.dock.bounce('critical');
        if (bounceId === -1) return;

        const stop = (): void => {
          app.removeListener('did-become-active', stop);
          app.dock?.cancelBounce(bounceId);
          if (stopActiveAttention === stop) stopActiveAttention = null;
        };

        stopActiveAttention = stop;
        app.once('did-become-active', stop);
      } else {
        let cleanupTimer: ReturnType<typeof setTimeout> | null = null;
        const stop = (): void => {
          if (cleanupTimer) clearTimeout(cleanupTimer);
          win.removeListener('focus', stop);
          if (!win.isDestroyed()) win.flashFrame(false);
          if (stopActiveAttention === stop) stopActiveAttention = null;
        };

        win.flashFrame(true);
        stopActiveAttention = stop;
        win.once('focus', stop);
        cleanupTimer = setTimeout(stop, TASKBAR_FLASH_DURATION_MS);
      }

      log.info('[notifications] requested taskbar attention', details);
    } catch (error) {
      stopActiveAttention = null;
      log.warn('[notifications] could not request taskbar attention', { ...details, error });
    }
  };

  const notificationService = createNativeNotificationService({
    getWindow,
    ensureWindow,
    routeService,
    isNotificationSupported: () => Notification.isSupported(),
    createNotification: (options) => {
      const notification = new Notification(options);
      return {
        onClick: (listener) => { notification.once('click', listener); },
        onClose: (listener) => { notification.once('close', listener); },
        onShow: (listener) => { notification.once('show', listener); },
        onFailed: (listener) => {
          notification.once('failed', (_event, error) => listener(error));
        },
        show: () => notification.show(),
        close: () => notification.close(),
      };
    },
    requestAttention: (window, details) => {
      requestTaskbarAttention(window as BrowserWindow, details);
    },
    logger: log,
  });

  ipcMain.on(IPC.notifyNotification, (_ipcEvent, payload: unknown) => {
    notificationService.handle(payload);
  });
}
