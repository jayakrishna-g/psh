import { notificationBus } from "../../../src/renderer/src/features/notifications/notification-bus";
import { registerActivityStoreConsumer } from "../../../src/renderer/src/features/notifications/consumers/activity-store-consumer";
import { registerUnreadCursorPublisher } from "../../../src/renderer/src/features/notifications/consumers/unread-cursor-publisher";
import {
  installUnreadActivityStorageSync,
  useUnreadChatsStore,
} from "../../../src/renderer/src/state/unread-chats-store";

const api = window.electronAPI;
const userId =
  new URLSearchParams(location.search).get("owner") ?? "fixture-user";
void useUnreadChatsStore.getState().setUserId(null);
const disposeSync = installUnreadActivityStorageSync(window);
const consumer = registerActivityStoreConsumer(notificationBus);
const disposePublisher = registerUnreadCursorPublisher(
  userId,
  (chats, owner, revision) => api.updateTrayUnreadChats(chats, owner, revision),
);

// Test-only entrypoint: real persisted cursors, consumer and preload transport;
// no Runtime, LLM, notifications permission request, or OS screen selection.
(window as any).petUnread = {
  ready: false,
  complete: (chatId: string, id: string, occurredAt: number) =>
    notificationBus.publish({
      type: "turn.completed",
      id,
      occurredAt,
      workspaceId: "pet",
      chatId,
      chatTitle: `Pet ${chatId}`,
    }),
  read: (chatId: string) =>
    useUnreadChatsStore.getState().markRead(chatId, "pet"),
  activities: () => useUnreadChatsStore.getState().activities,
};
Promise.resolve(useUnreadChatsStore.getState().setUserId(userId)).then(() => {
  (window as any).petUnread.ready = true;
});
window.addEventListener(
  "beforeunload",
  () => {
    disposePublisher();
    disposeSync();
    consumer.unsubscribe();
  },
  { once: true },
);
