import { NEW_CHAT_DRAFT_CHAT_ID } from '@/features/chat/lib/new-chat-draft';
import type { ChatSidePanelState } from './chat-ui-store';

/**
 * The New Chat page is where a chat starts, not where work is kept: its side
 * panel opens collapsed every time, whatever was left open there before. A chat
 * is the other way round: it remembers what its reader did in it.
 */
export function alwaysStartsCollapsed(chatId: string): boolean {
  return chatId === NEW_CHAT_DRAFT_CHAT_ID;
}

type StoredVisibility = Pick<ChatSidePanelState, 'toolsCollapsed' | 'activeTool' | 'miniDockState'>;

/**
 * Whether a chat's side panel opens visible: as its reader left it, and, for a
 * record from before the choice was kept, open only if it has tools to show.
 */
export function sidePanelStartsOpen(chatId: string, stored: StoredVisibility | null | undefined): boolean {
  if (alwaysStartsCollapsed(chatId)) return false;
  return stored?.toolsCollapsed === false
    || (stored?.toolsCollapsed !== true && Boolean(stored?.activeTool || stored?.miniDockState));
}

/**
 * The side panel a chat starts with when the New Chat page creates it: the
 * tools set up there, put away. The panel is the reader's to open in the chat,
 * and that choice is then the chat's own.
 */
export function sidePanelForNewChat(
  draft: ChatSidePanelState | null | undefined,
  liveMiniDockState?: unknown,
): ChatSidePanelState | null {
  if (!draft && !liveMiniDockState) return null;
  return {
    ...draft,
    ...(liveMiniDockState ? { miniDockState: liveMiniDockState } : {}),
    toolsCollapsed: true,
  };
}
