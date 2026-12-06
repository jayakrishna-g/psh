import { deleteChat } from 'cairnly-runtime-bindings/api';

import { useChatUiStore } from '@/chat-dock/chat-ui-store';
import { closeChatPanel, closeHostedChatTabs, closeMiniDockPanel, forgetWorkspaceWorkbench } from '@/chat-dock/dock-actions';
import { getAllPaneStates } from '@/chat-dock/conversation-pane-state-store';
import { isWorkbenchFullScreen } from '@/chat-dock/workbench-chat-tabs';
import { PANE_CHAT_TAB_ID } from '@/chat-dock/tool-panels';
import { forgetChatScroll } from '@/features/chat/components/chat-shell/chat-scroll-memory';
import { chatStreamKey } from '@/features/chat/state/chat-stream-store';
import { forgetRecentChat, forgetWorkspaceRecentChats } from '@/features/chat/state/recent-chats';
import { useUnreadChatsStore } from '@/state/unread-chats-store';

export async function deleteChatWithUiCleanup(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
): Promise<void> {
  await deleteChat(runtimeUrl, workspaceId, chatId);
  clearArchivedChatUi(workspaceId, chatId);
}

/** Used after another actor has already archived the chat in Runtime. */
export function clearArchivedChatUi(workspaceId: string, chatId: string): void {
  useChatUiStore.getState().removeChatScopedUiState(workspaceId, chatId);
  useUnreadChatsStore.getState().removeChat(chatId);
  forgetChatScroll(chatStreamKey(workspaceId, chatId));
  forgetRecentChat(workspaceId, chatId);
  closeHostedChatTabs((chat) => chat.workspaceId === workspaceId && chat.chatId === chatId);
}

/** Preserve a workbench's other chats, files and tools when its base chat is archived. */
export function closeArchivedChatPanes(workspaceId: string, chatId: string): boolean {
  let keptWorkbench = false;
  for (const [paneId, pane] of Object.entries(getAllPaneStates())) {
    if (pane.workspaceId !== workspaceId || pane.chatId !== chatId) continue;
    if (isWorkbenchFullScreen(paneId)) {
      closeMiniDockPanel(paneId, PANE_CHAT_TAB_ID);
      keptWorkbench = true;
    } else {
      closeChatPanel(paneId);
    }
  }
  return keptWorkbench;
}

/** Visibility was already committed in Runtime; this only releases project UI. */
export function clearArchivedWorkspaceUi(workspaceId: string): void {
  for (const [paneId, pane] of Object.entries(getAllPaneStates())) {
    if (pane.workspaceId === workspaceId) closeChatPanel(paneId);
  }
  forgetWorkspaceWorkbench(workspaceId);
  useChatUiStore.getState().removeWorkspaceScopedUiState(workspaceId);
  useUnreadChatsStore.getState().removeWorkspace(workspaceId);
  forgetWorkspaceRecentChats(workspaceId);
}
