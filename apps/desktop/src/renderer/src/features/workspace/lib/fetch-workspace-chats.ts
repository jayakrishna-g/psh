import { fetchPinnedChats, listChats } from 'cairnly-runtime-bindings/api';
import type { ChatSummary } from 'cairnly-runtime-bindings/types';
import { isRuntimeError, listAllChats, type ChatListSort } from 'cairnly-runtime-bindings/api';

export type WorkspaceChatData = {
  pinnedChats: ChatSummary[];
  recentChats: ChatSummary[];
  hasMore: boolean;
};

export async function fetchWorkspaceChats(
  runtimeUrl: string,
  workspaceId: string,
  limit: number,
): Promise<WorkspaceChatData> {
  const [pinnedChats, allChats] = await Promise.all([
    fetchPinnedChats(runtimeUrl, workspaceId),
    listChats(runtimeUrl, workspaceId, { limit }),
  ]);
  const pinnedIds = new Set(pinnedChats.map((chat) => chat.chat_id));
  return {
    pinnedChats,
    recentChats: allChats.filter((chat) => !pinnedIds.has(chat.chat_id) && !chat.is_pinned),
    hasMore: allChats.length >= limit,
  };
}

export type CrossProjectChatData = {
  chats: ChatSummary[];
  hasMore: boolean;
};

/** Fetch one runtime's chats in one request, with a compatibility fallback only
 * for older runtimes without GET /api/chats. Keep this transport independent of
 * renderer providers so both clients and tests can use the same contract. */
export async function fetchCrossProjectChats(
  runtimeUrl: string,
  workspaceIds: readonly string[],
  limit: number,
  sort: ChatListSort,
): Promise<CrossProjectChatData> {
  try {
    const chats = await listAllChats(runtimeUrl, { workspaceIds, sort, limit });
    return { chats, hasMore: chats.length >= limit };
  } catch (error) {
    if (!isRuntimeError(error) || error.status !== 404) throw error;
  }
  const lists = await Promise.all(workspaceIds.map(async (workspaceId) => ({
    workspaceId,
    data: await fetchWorkspaceChats(runtimeUrl, workspaceId, limit),
  })));
  return {
    chats: lists.flatMap(({ workspaceId, data }) =>
      [...data.pinnedChats, ...data.recentChats].map((chat) => ({ ...chat, workspace_id: workspaceId }))),
    hasMore: lists.some(({ data }) => data.hasMore),
  };
}
