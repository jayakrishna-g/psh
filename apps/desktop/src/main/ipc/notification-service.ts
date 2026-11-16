import {
  isNativeNotificationRequest,
  type NativeNotificationRequest,
  type NotificationEvent,
} from '../../shared/notification-events.js';

export type NotificationWindow = {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
};

export type NativeNotificationHandle = {
  onClick(listener: () => void): void;
  onClose(listener: () => void): void;
  onShow(listener: () => void): void;
  onFailed(listener: (error: unknown) => void): void;
  show(): void;
  close(): void;
};

type NotificationDetails = {
  eventType: NotificationEvent['type'];
  eventId: string;
  workspaceId: string | null;
  /** null for task-lifecycle notifications, which are not chat-anchored. */
  chatId: string | null;
};

type NativeNotificationServiceDeps = {
  getWindow: () => NotificationWindow | null;
  ensureWindow: () => NotificationWindow | null;
  routeService: {
    setNextInitialRoute(route: string): void;
    navigateTo(route: string, reason?: string): void;
  };
  isNotificationSupported: () => boolean;
  createNotification: (options: { title: string; body: string }) => NativeNotificationHandle;
  requestAttention: (window: NotificationWindow, details: NotificationDetails) => void;
  logger: {
    info(message: string, details?: unknown): void;
    warn(message: string, details?: unknown): void;
  };
  maxActiveNotifications?: number;
};

const DEFAULT_MAX_ACTIVE_NOTIFICATIONS = 100;

/** Where clicking a notification lands. Task-lifecycle events have no chat,
 *  so they open the task list instead. */
export function chatRouteForNotification(
  event: NotificationEvent,
): string | null {
  if (!event.chatId) return SCHEDULED_TASKS_ROUTE;
  if (!event.workspaceId) return null;
  return `/workspace/${encodeURIComponent(event.workspaceId)}/chat/${encodeURIComponent(event.chatId)}`;
}

const SCHEDULED_TASKS_ROUTE = '/scheduled-tasks';

function usableWindow(window: NotificationWindow | null): NotificationWindow | null {
  return window && !window.isDestroyed() ? window : null;
}

export function createNativeNotificationService(deps: NativeNotificationServiceDeps): {
  handle(payload: unknown): void;
} {
  const activeNotifications = new Map<string, NativeNotificationHandle>();
  const maxActiveNotifications = Math.max(
    1,
    deps.maxActiveNotifications ?? DEFAULT_MAX_ACTIVE_NOTIFICATIONS,
  );

  const closeOldestNotifications = (): void => {
    while (activeNotifications.size > maxActiveNotifications) {
      const oldest = activeNotifications.entries().next().value as
        | [string, NativeNotificationHandle]
        | undefined;
      if (!oldest) return;
      const [key, notification] = oldest;
      activeNotifications.delete(key);
      try {
        notification.close();
      } catch (error) {
        deps.logger.warn('[notifications] could not close retained notification', { key, error });
      }
    }
  };

  const focusNotificationChat = (request: NativeNotificationRequest): void => {
    const route = chatRouteForNotification(request.event);
    if (!route) return;

    let window = usableWindow(deps.getWindow());
    const isNewWindow = !window;
    if (isNewWindow) {
      deps.routeService.setNextInitialRoute(route);
      try {
        window = usableWindow(deps.ensureWindow());
      } catch (error) {
        deps.logger.warn('[notifications] could not recreate window after notification click', error);
        return;
      }
    }
    if (!window) {
      deps.logger.warn('[notifications] could not focus notification chat: no window');
      return;
    }

    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (!isNewWindow) {
      deps.routeService.navigateTo(route, 'native_notification');
    }
  };

  return {
    handle: (payload) => {
      if (!isNativeNotificationRequest(payload)) {
        deps.logger.warn('[notifications] ignored invalid native notification payload');
        return;
      }

      const { event } = payload;
      const { workspaceId } = event;
      if (!workspaceId) {
        deps.logger.warn('[notifications] ignored native notification without workspace');
        return;
      }
      const details: NotificationDetails = {
        eventType: event.type,
        eventId: event.id,
        workspaceId,
        chatId: event.chatId,
      };
      // Scheduled-task events happen in the background by definition; unlike
      // turn completions (which the user is usually watching), they must
      // surface even when the window is focused or closed.
      const isSchedulerEvent =
        event.type === 'scheduler.run.completed' || event.type === 'scheduler.task';
      const window = usableWindow(deps.getWindow());
      if (!window && !isSchedulerEvent) {
        deps.logger.info('[notifications] suppressed native notification: no active window', details);
        return;
      }
      if (window?.isFocused() && !isSchedulerEvent) {
        deps.logger.info('[notifications] suppressed native notification: window focused', details);
        return;
      }

      const key = `${event.type}:${event.chatId}:${event.id}`;
      if (activeNotifications.has(key)) {
        deps.logger.info('[notifications] suppressed duplicate native notification', details);
        return;
      }

      if (window) deps.requestAttention(window, details);
      if (!deps.isNotificationSupported()) {
        deps.logger.warn('[notifications] suppressed native notification: unsupported platform', details);
        return;
      }

      deps.logger.info('[notifications] received native notification request', details);
      let notification: NativeNotificationHandle;
      try {
        notification = deps.createNotification({
          title: payload.title,
          body: payload.body?.trim() || event.chatTitle?.trim() || payload.untitledChatTitle,
        });
      } catch (error) {
        deps.logger.warn('[notifications] could not create native notification', {
          ...details,
          error,
        });
        return;
      }
      activeNotifications.set(key, notification);

      const release = (): void => {
        activeNotifications.delete(key);
      };
      notification.onClick(() => {
        release();
        focusNotificationChat(payload);
      });
      notification.onClose(release);
      notification.onShow(() => {
        deps.logger.info('[notifications] showed native notification', details);
      });
      notification.onFailed((error) => {
        release();
        deps.logger.warn('[notifications] native notification failed', { ...details, error });
      });

      closeOldestNotifications();
      try {
        notification.show();
      } catch (error) {
        release();
        deps.logger.warn('[notifications] could not show native notification', { ...details, error });
      }
    },
  };
}
