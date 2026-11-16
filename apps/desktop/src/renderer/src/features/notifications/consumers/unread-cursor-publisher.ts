import type { TrayChatActivityItem } from "@shared/runtime-host-types";
import {
  listUnreadChatActivities,
  useUnreadChatsStore,
} from "@/state/unread-chats-store";

/** Both Desktop surfaces publish the same serialized, account-scoped UI cursors. */
export function registerUnreadCursorPublisher(
  userId: string,
  publish: (
    chats: TrayChatActivityItem[],
    userId: string,
    revision: number,
  ) => void,
): () => void {
  const send = () => {
    const state = useUnreadChatsStore.getState();
    if (state.scopeReady && state.scopeUserId === userId) {
      publish(
        listUnreadChatActivities(state.activities),
        userId,
        state.revision,
      );
    }
  };
  const dispose = useUnreadChatsStore.subscribe((next, previous) => {
    if (
      next.activities !== previous.activities ||
      next.scopeReady !== previous.scopeReady
    )
      send();
  });
  send();
  return dispose;
}
