import { useLayoutEffect } from "react";
import { useActiveChatStore } from "@/state/active-chat-store";

/** Hidden mounted conversations continue streaming but never claim to be read. */
export function usePetChatVisibility(
  workspaceId: string | null,
  chatId: string | null,
  active: boolean,
): void {
  useLayoutEffect(() => {
    const store = useActiveChatStore.getState();
    const visible = Boolean(active && workspaceId && chatId);
    store.setOpenedChats(
      visible ? [{ workspaceId: workspaceId!, chatId: chatId! }] : [],
    );
    store.setActive(visible ? workspaceId : null, visible ? chatId : null);
    return () => {
      const current = useActiveChatStore.getState();
      if (current.workspaceId === workspaceId && current.chatId === chatId)
        current.setActive(null, null);
      current.setOpenedChats([]);
    };
  }, [workspaceId, chatId, active]);
}
