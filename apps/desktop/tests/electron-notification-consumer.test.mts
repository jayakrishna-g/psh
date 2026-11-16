import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  NativeNotificationRequest,
  NotificationEvent,
} from '../src/shared/notification-events.ts';

// The unread store rereads storage before each write, so storage must keep
// what it is given, as Electron's does.
const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  },
});

if (typeof globalThis.navigator === 'undefined') {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { language: 'en-US' },
  });
}

const delivered: NativeNotificationRequest[] = [];
Object.defineProperty(globalThis, 'document', {
  configurable: true,
  value: { hasFocus: () => false },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    electronAPI: {
      notifyNotification: (request: NativeNotificationRequest) => delivered.push(request),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  },
});

const [
  { createNotificationBus },
  { registerActivityStoreConsumer },
  { registerElectronNotificationConsumer },
  { i18nReady },
  { useRendererPreferencesStore },
  { useUnreadChatsStore },
] = await Promise.all([
  import('../src/renderer/src/features/notifications/notification-bus.ts'),
  import('../src/renderer/src/features/notifications/consumers/activity-store-consumer.ts'),
  import('../src/renderer/src/features/notifications/consumers/electron-notification-consumer.ts'),
  import('../src/renderer/src/lib/i18n.ts'),
  import('../src/renderer/src/state/preferences-store.ts'),
  import('../src/renderer/src/state/unread-chats-store.ts'),
]);

await i18nReady;

// Web Locks can finish after a timer tick. Observe the store's actual write.
function activityRecorded(chatId: string): Promise<void> {
  if (useUnreadChatsStore.getState().activities[chatId]) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const unsubscribe = useUnreadChatsStore.subscribe((state) => {
      if (!state.activities[chatId]) return;
      clearTimeout(timeout);
      unsubscribe();
      resolve();
    });
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error(`No activity recorded for ${chatId}`));
    }, 5000);
  });
}

const completed: NotificationEvent = {
  type: 'turn.completed',
  id: 'assistant-1',
  occurredAt: 1,
  workspaceId: 'workspace-1',
  chatId: 'chat-1',
  chatTitle: 'Compile the app',
};

test('Electron preference suppresses native delivery without suppressing activity state', async () => {
  const bus = createNotificationBus();
  delivered.length = 0;
  useUnreadChatsStore.setState({ activities: {} });
  useRendererPreferencesStore.setState({ notifications: { desktopEnabled: false } });
  const activity = registerActivityStoreConsumer(bus);
  const electron = registerElectronNotificationConsumer(bus);

  try {
    bus.publish(completed);
    assert.equal(delivered.length, 0);
    await activityRecorded('chat-1');
    assert.equal(
      useUnreadChatsStore.getState().activities['chat-1']?.lastCompletedId,
      'assistant-1',
    );

    useRendererPreferencesStore.setState({ notifications: { desktopEnabled: true } });
    bus.publish({
      ...completed,
      id: 'assistant-2',
      chatId: 'chat-2',
    });
    bus.publish({
      ...completed,
      type: 'approval.required',
      id: 'approval-1',
      chatId: 'chat-3',
    });
    bus.publish({ ...completed, workspaceId: null, chatId: 'chat-no-workspace' });

    assert.deepEqual(delivered.map((request) => request.event.type), [
      'turn.completed',
      'approval.required',
    ]);
    assert.deepEqual(delivered.map((request) => request.title), [
      'Task completed',
      'Approval needed',
    ]);
    await activityRecorded('chat-2');
    assert.equal(
      useUnreadChatsStore.getState().activities['chat-2']?.lastCompletedId,
      'assistant-2',
    );
    assert.equal(useUnreadChatsStore.getState().activities['chat-3'], undefined);
  } finally {
    activity.unsubscribe();
    electron.unsubscribe();
  }
});
