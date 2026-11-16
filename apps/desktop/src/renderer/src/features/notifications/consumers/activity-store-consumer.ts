import { Subscription, filter } from 'rxjs';

import { isTurnCompletedNotificationEvent } from '@shared/notification-events';

import { useActiveChatStore } from '@/state/active-chat-store';
import { useUnreadChatsStore } from '@/state/unread-chats-store';

import type { NotificationBus } from '../notification-bus';

function isAppFocused(): boolean {
  return typeof document !== 'undefined' && document.hasFocus();
}

function markActiveChatRead(): void {
  if (!isAppFocused()) return;
  const { chatId, workspaceId } = useActiveChatStore.getState();
  const activity = chatId ? useUnreadChatsStore.getState().activities[chatId] : null;
  if (chatId && activity && activity.workspaceId === workspaceId && activity.lastReadId !== activity.lastCompletedId) {
    void useUnreadChatsStore.getState().markRead(chatId, workspaceId);
  }
}

export function registerActivityStoreConsumer(bus: NotificationBus): Subscription {
  const subscriptions = new Subscription();
  subscriptions.add(
    bus.events$
      .pipe(filter(isTurnCompletedNotificationEvent))
      .subscribe({
        next: (event) => {
          try {
            const active = useActiveChatStore.getState();
            const readNow = active.chatId === event.chatId
              && active.workspaceId === event.workspaceId && isAppFocused();
            useUnreadChatsStore.getState().recordCompletion(event, readNow);
          } catch (error) {
            console.error('[notifications] activity consumer failed', error);
          }
        },
        error: (error) => console.error('[notifications] activity stream failed', error),
      }),
  );

  subscriptions.add(
    useActiveChatStore.subscribe((next, previous) => {
      if (next.chatId !== previous.chatId || next.workspaceId !== previous.workspaceId) {
        markActiveChatRead();
      }
    }),
  );
  // A turn observed in the other renderer may arrive through storage sync.
  // Apply the same visible/focused rule, with a no-op guard to prevent loops.
  subscriptions.add(useUnreadChatsStore.subscribe((next, previous) => {
    if (next.activities !== previous.activities) markActiveChatRead();
  }));

  if (typeof window !== 'undefined') {
    window.addEventListener('focus', markActiveChatRead);
    subscriptions.add(() => window.removeEventListener('focus', markActiveChatRead));
  }

  return subscriptions;
}
