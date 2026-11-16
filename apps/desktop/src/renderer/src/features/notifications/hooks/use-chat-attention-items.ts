import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useChatStreamStore } from '@/features/chat/state/chat-stream-store';
import { pendingInteractionNeed } from '@/features/chat/lib/pending-interaction';
import { useActiveChatStore } from '@/state/active-chat-store';
import { useUnreadChatsStore } from '@/state/unread-chats-store';
import { collectChatAttention, type ChatAttentionItem } from '../chat-attention';

type StreamStoreState = ReturnType<typeof useChatStreamStore.getState>;

/**
 * A primitive fingerprint of the live attention inputs. Selecting a string
 * keeps subscribers from re-rendering on token deltas: it only changes when
 * a chat starts/stops working, gets or clears a pending request, or flips
 * plan review.
 */
export function liveAttentionSignature(state: StreamStoreState, workspaceIds?: ReadonlySet<string>): string {
  const keys = new Set([
    ...Object.keys(state.workingByChatId),
    ...Object.keys(state.pendingDeferredByChatId),
    ...Object.keys(state.planReviewStateByChatId),
  ]);
  const parts: string[] = [];
  for (const key of keys) {
    if (workspaceIds && !workspaceIds.has(key.slice(0, key.indexOf('\u001f')))) continue;
    const working = state.workingByChatId[key] === true;
    const need = pendingInteractionNeed(state.pendingDeferredByChatId[key]);
    const plan = state.planReviewStateByChatId[key] === true;
    if (!working && !need && !plan) continue;
    parts.push(`${key}|${working ? 'w' : ''}${need ?? ''}${plan ? 'p' : ''}|${state.chatsById[key]?.title ?? ''}`);
  }
  return parts.sort().join('\n');
}

/** Every chat that deserves attention right now, across all workspaces. */
export function useChatAttentionItems(workspaceIds?: readonly string[]): ChatAttentionItem[] {
  const owned = useMemo(() => workspaceIds ? new Set(workspaceIds) : undefined, [workspaceIds]);
  const signature = useChatStreamStore(state => liveAttentionSignature(state, owned));
  const activities = useUnreadChatsStore(useShallow(state => owned
    ? Object.fromEntries(Object.entries(state.activities).filter(([, activity]) => activity.workspaceId === null || owned.has(activity.workspaceId)))
    : state.activities));
  const [focusedWorkspaceId, focusedChatId] = useActiveChatStore(useShallow(state =>
    !owned || (state.workspaceId && owned.has(state.workspaceId))
      ? [state.workspaceId, state.chatId] as const : [null, null] as const));
  return useMemo(() => {
    const stream = useChatStreamStore.getState();
    const items = collectChatAttention({
      workingByChatId: stream.workingByChatId,
      pendingDeferredByChatId: stream.pendingDeferredByChatId,
      planReviewStateByChatId: stream.planReviewStateByChatId,
      chatsById: stream.chatsById,
      activities,
      focused: { workspaceId: focusedWorkspaceId, chatId: focusedChatId },
    });
    return owned ? items.filter(item => owned.has(item.workspaceId)) : items;
    // `signature` stands in for the live maps read through getState().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, activities, focusedWorkspaceId, focusedChatId, owned]);
}
