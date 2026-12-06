/**
 * Chats in the order the reader last focused them, most recent first — the
 * list the Ctrl+Tab switcher walks. Persisted so it survives a restart.
 * Deleting a chat or removing its project drops its entries.
 */

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { useActiveChatStore } from '@/state/active-chat-store';
import { chatStreamKey } from './chat-stream-store';

export type RecentChat = {
  workspaceId: string;
  chatId: string;
  /** The title when last seen, for after a restart before chats load. */
  title: string | null;
};

export const MAX_RECENT_CHATS = 20;

export function sameRecentChat(
  a: Pick<RecentChat, 'workspaceId' | 'chatId'>,
  b: Pick<RecentChat, 'workspaceId' | 'chatId'>,
): boolean {
  return a.workspaceId === b.workspaceId && a.chatId === b.chatId;
}

/** `chat` moves to the front; a title it doesn't know keeps the one it had. */
export function withRecentChat(chats: readonly RecentChat[], chat: RecentChat): RecentChat[] {
  const previous = chats.find((entry) => sameRecentChat(entry, chat));
  const rest = chats.filter((entry) => !sameRecentChat(entry, chat));
  return [{ ...chat, title: chat.title ?? previous?.title ?? null }, ...rest].slice(0, MAX_RECENT_CHATS);
}

/** Record titles seen elsewhere; returns `chats` itself when none changed. */
export function withRecentChatTitles(
  chats: readonly RecentChat[],
  titleOf: (chat: RecentChat) => string | null,
): readonly RecentChat[] {
  let changed = false;
  const next = chats.map((chat) => {
    const title = titleOf(chat);
    if (!title || title === chat.title) return chat;
    changed = true;
    return { ...chat, title };
  });
  return changed ? next : chats;
}

type RecentChatsState = {
  chats: readonly RecentChat[];
  touch: (chat: RecentChat) => void;
  rememberTitles: (titleOf: (chat: RecentChat) => string | null) => void;
  forget: (shouldForget: (chat: RecentChat) => boolean) => void;
};

function normalizeChats(value: unknown): RecentChat[] {
  if (!Array.isArray(value)) return [];
  const chats: RecentChat[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const { workspaceId, chatId, title } = entry as Partial<RecentChat>;
    if (typeof workspaceId !== 'string' || typeof chatId !== 'string') continue;
    if (chats.some((chat) => sameRecentChat(chat, { workspaceId, chatId }))) continue;
    chats.push({ workspaceId, chatId, title: typeof title === 'string' ? title : null });
  }
  return chats.slice(0, MAX_RECENT_CHATS);
}

export const useRecentChatsStore = create<RecentChatsState>()(
  persist(
    (set) => ({
      chats: [],
      touch: (chat) => set((current) => ({ chats: withRecentChat(current.chats, chat) })),
      rememberTitles: (titleOf) => set((current) => {
        const chats = withRecentChatTitles(current.chats, titleOf);
        return chats === current.chats ? current : { chats };
      }),
      forget: (shouldForget) => set((current) => {
        const chats = current.chats.filter((chat) => !shouldForget(chat));
        return chats.length === current.chats.length ? current : { chats };
      }),
    }),
    {
      name: 'cairnly:renderer:recent-chats:v1',
      version: 1,
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ chats: state.chats }),
      merge: (persisted, current) => ({
        ...current,
        chats: normalizeChats((persisted as Partial<RecentChatsState> | undefined)?.chats),
      }),
    },
  ),
);

export function forgetRecentChat(workspaceId: string, chatId: string): void {
  useRecentChatsStore.getState().forget((chat) => sameRecentChat(chat, { workspaceId, chatId }));
}

export function forgetWorkspaceRecentChats(workspaceId: string): void {
  useRecentChatsStore.getState().forget((chat) => chat.workspaceId === workspaceId);
}

/**
 * Record every chat the reader focuses. The active-chat store follows the
 * focused pane (and a full-screen workbench's focused chat tab), so this
 * sees split panes and tabs as well as sidebar clicks.
 */
export function trackRecentChats(): () => void {
  let last: string | null = null;
  const record = ({ workspaceId, chatId }: { workspaceId: string | null; chatId: string | null }) => {
    if (!workspaceId || !chatId) return;
    const key = chatStreamKey(workspaceId, chatId);
    if (key === last) return;
    last = key;
    useRecentChatsStore.getState().touch({ workspaceId, chatId, title: null });
  };
  record(useActiveChatStore.getState());
  return useActiveChatStore.subscribe(record);
}
