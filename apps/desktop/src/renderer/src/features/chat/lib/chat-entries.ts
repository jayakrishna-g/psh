/**
 * Chats as the command palette lists them: the recently focused ones first
 * (state/recent-chats.ts), then every other chat the app has already loaded
 * a list for. Nothing here fetches — it reads what the sidebar and the
 * stream store hold, so the palette opens instantly.
 */

import type { QueryClient } from '@tanstack/react-query';
import type { ChatSummary } from 'cairnly-runtime-bindings/types';
import { chatStreamKey, useChatStreamStore } from '@/features/chat/state/chat-stream-store';
import { sameRecentChat, useRecentChatsStore, type RecentChat } from '@/features/chat/state/recent-chats';
import type { CrossProjectChatData, WorkspaceChatData } from '@/features/workspace/hooks/use-workspace-chats';
import { knownWorkspaceLabels } from '@/features/workspace/lib/worktree-naming';
import { queryKeys } from '@/lib/query-keys';

export type ChatEntry = {
  workspaceId: string;
  chatId: string;
  title: string;
  workspaceLabel: string | null;
  /** The chat on screen now. */
  current: boolean;
};

type ChatRef = Pick<RecentChat, 'workspaceId' | 'chatId'>;

/**
 * Every loaded chat summary with its project: each project's pinned and
 * recent lists, and the flat Projects list's pages across projects.
 */
function loadedChatSummaries(queryClient: QueryClient): Array<{ workspaceId: string; chat: ChatSummary }> {
  const loaded: Array<{ workspaceId: string; chat: ChatSummary }> = [];
  const lists = queryClient.getQueriesData<WorkspaceChatData | CrossProjectChatData>({
    queryKey: queryKeys.workspaceChatsAll(),
  });
  for (const [key, data] of lists) {
    if (!data) continue;
    if ('chats' in data) {
      for (const chat of data.chats) {
        if (chat.workspace_id) loaded.push({ workspaceId: chat.workspace_id, chat });
      }
      continue;
    }
    // ['workspaceChats', workspaceId, runtimeUrl, generation, limit]
    const workspaceId = typeof key[1] === 'string' ? key[1] : null;
    if (!workspaceId) continue;
    for (const chat of [...(data.pinnedChats ?? []), ...(data.recentChats ?? [])]) loaded.push({ workspaceId, chat });
  }
  return loaded;
}

/** A chat's title from what is already loaded: its live stream, then the sidebar's lists. */
export function loadedChatTitle(queryClient: QueryClient, chat: ChatRef): string | null {
  const live = useChatStreamStore.getState().chatsById[chatStreamKey(chat.workspaceId, chat.chatId)]?.title;
  if (live) return live;
  const loaded = loadedChatSummaries(queryClient).find((entry) => (
    entry.workspaceId === chat.workspaceId && entry.chat.chat_id === chat.chatId && entry.chat.title
  ));
  return loaded?.chat.title ?? null;
}

/** The recently focused chats, most recent first, the current one included. */
export function recentChatEntries(queryClient: QueryClient, current: ChatRef | null, untitled: string): ChatEntry[] {
  // Keep the stored titles fresh for the next launch, before chats load.
  useRecentChatsStore.getState().rememberTitles((chat) => loadedChatTitle(queryClient, chat));
  const labels = knownWorkspaceLabels(queryClient);
  return useRecentChatsStore.getState().chats.map((chat) => ({
    workspaceId: chat.workspaceId,
    chatId: chat.chatId,
    title: chat.title ?? untitled,
    workspaceLabel: labels.get(chat.workspaceId) ?? null,
    current: current !== null && sameRecentChat(chat, current),
  }));
}

/** Recent chats, then every other loaded chat by last activity. */
export function knownChatEntries(queryClient: QueryClient, current: ChatRef | null, untitled: string): ChatEntry[] {
  const entries = recentChatEntries(queryClient, current, untitled);
  const seen = new Set(entries.map((entry) => chatStreamKey(entry.workspaceId, entry.chatId)));
  const labels = knownWorkspaceLabels(queryClient);
  const others = loadedChatSummaries(queryClient)
    .filter(({ workspaceId, chat }) => {
      const key = chatStreamKey(workspaceId, chat.chat_id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (b.chat.updated_at ?? '').localeCompare(a.chat.updated_at ?? ''));
  for (const { workspaceId, chat } of others) {
    entries.push({
      workspaceId,
      chatId: chat.chat_id,
      title: chat.title ?? untitled,
      workspaceLabel: labels.get(workspaceId) ?? null,
      current: current !== null && sameRecentChat({ workspaceId, chatId: chat.chat_id }, current),
    });
  }
  return entries;
}
