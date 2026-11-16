import { Subscription, filter } from 'rxjs';

import type { NotificationEvent } from '@shared/notification-events';

import { getElectronAPI } from '@/lib/rpc';
import i18n from '@/lib/i18n';
import { useRendererPreferencesStore } from '@/state/preferences-store';

import type { NotificationBus } from '../notification-bus';

function titleKey(event: NotificationEvent): string {
  switch (event.type) {
    case 'turn.completed':
      return 'notifications:turn_completion.title';
    case 'approval.required':
      return 'notifications:approval_required.title';
    case 'scheduler.run.completed':
      switch (event.outcome) {
        case 'error':
          return 'notifications:scheduler_run.failed_title';
        case 'interrupted':
          return 'notifications:scheduler_run.interrupted_title';
        default:
          return 'notifications:scheduler_run.title';
      }
    case 'scheduler.task':
      return event.kind === 'cancelled'
        ? 'notifications:scheduler_task.stopped_title'
        : 'notifications:scheduler_task.title';
  }
}

export function registerElectronNotificationConsumer(bus: NotificationBus): Subscription {
  return bus.events$
    .pipe(filter((event) => Boolean(event.workspaceId)
      && !(event.type === 'turn.completed' && event.quiet)))
    .subscribe({
      next: (event) => {
        try {
          if (!useRendererPreferencesStore.getState().notifications.desktopEnabled) return;
          getElectronAPI().notifyNotification({
            event,
            title: i18n.t(titleKey(event)),
            untitledChatTitle: i18n.t('notifications:turn_completion.untitled_chat'),
            // Scheduler events attach a detail line (schedule, duration, next
            // run, or the error); other events fall back to the chat title.
            ...(event.detail ? { body: event.detail } : {}),
          });
        } catch (error) {
          console.error('[notifications] Electron consumer failed', error);
        }
      },
      error: (error) => console.error('[notifications] Electron stream failed', error),
    });
}
