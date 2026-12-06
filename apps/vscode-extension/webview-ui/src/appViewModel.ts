import type { ChatSummary } from 'cairnly-runtime-bindings';

export function topbarTitleForView({
  showHistory,
  isNewChatMode,
  activeChat,
}: {
  showHistory: boolean;
  isNewChatMode: boolean;
  activeChat: Pick<ChatSummary, 'chat_id' | 'title'> | null;
}): string {
  if (showHistory) return 'Recent chats';
  if (isNewChatMode) return 'New chat';
  return activeChat?.title || activeChat?.chat_id || 'Chat';
}

export function shouldStartNewChatFromComposer({
  showHistory,
  isNewChatMode,
}: {
  showHistory: boolean;
  isNewChatMode: boolean;
}): boolean {
  return showHistory || isNewChatMode;
}

export function shouldShowComposerStatus({
  showHistory,
}: {
  showHistory: boolean;
}): boolean {
  return !showHistory;
}

export function shouldShowHomeMarketplace({
  showHistory,
}: {
  showHistory: boolean;
}): boolean {
  return showHistory;
}
