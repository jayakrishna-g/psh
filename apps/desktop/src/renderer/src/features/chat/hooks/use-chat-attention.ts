import { useCallback, useMemo } from 'react';
import { chatStreamKey, useChatStreamStore } from '@/features/chat/state/chat-stream-store';
import { pendingInteractionNeed } from '@/features/chat/lib/pending-interaction';
import {
  resolveChatNotificationCategory,
  type ChatNotificationCategory,
} from '@/features/notifications/notification-ui-state';
import { useActiveChatStore } from '@/state/active-chat-store';
import { isChatActivityUnread, useUnreadChatsStore } from '@/state/unread-chats-store';
import { useIsChatStreaming, useLivePlanReviewState } from './use-stream-state';

/**
 * The attention category of one chat: what the sidebar dot, chat tab and
 * hover card show. Every selector returns a primitive, so a row re-renders
 * only when its own category inputs change, never on stream deltas.
 *
 * `hasPendingPlan` is the chat-summary fallback used until the transcript
 * has been hydrated this session.
 */
export function useChatNotificationCategory(
  workspaceId: string,
  chatId: string,
  hasPendingPlan = false,
): ChatNotificationCategory | null {
  const key = chatStreamKey(workspaceId, chatId);
  const isStreaming = useIsChatStreaming(workspaceId, chatId);
  const livePlanReviewState = useLivePlanReviewState(workspaceId, chatId);
  const need = useChatStreamStore((state) => pendingInteractionNeed(state.pendingDeferredByChatId[key]));
  const hasUnreadCompletion = useUnreadChatsStore((state) => isChatActivityUnread(state.activities[chatId]));
  const isFocused = useActiveChatStore((state) => (
    state.workspaceId === workspaceId && state.chatId === chatId
  ));
  return resolveChatNotificationCategory({
    needsApproval: need !== null,
    needsAnswer: need === 'answer',
    isStreaming,
    planReady: livePlanReviewState ?? hasPendingPlan,
    hasUnreadCompletion,
    isFocused,
  });
}

export type ChatInboxInput = {
  workspaceId: string;
  chatId: string;
  /** The chat summary's pending plan, until the transcript hydrates. */
  hasPendingPlan: boolean;
  /** Running background shells, from the chat summary. */
  backgroundTaskCount: number;
};

export type ChatInboxFlags = {
  /** An approval, a question or a plan waits on the user. */
  needsYou: boolean;
  /** A turn is streaming or background work is running. */
  working: boolean;
};

const NO_FLAGS: ChatInboxFlags = { needsYou: false, working: false };

/**
 * The inbox flags of many chats at once, keyed by `chatStreamKey`. The store
 * selector returns one string, so the list re-renders only when a chat moves
 * between shelves, never on stream deltas.
 */
export function useChatInboxFlags(chats: readonly ChatInboxInput[]): (workspaceId: string, chatId: string) => ChatInboxFlags {
  const signature = useChatStreamStore((state) => chats.map((chat) => {
    const key = chatStreamKey(chat.workspaceId, chat.chatId);
    const needsYou = pendingInteractionNeed(state.pendingDeferredByChatId[key]) !== null
      || (state.planReviewStateByChatId[key] ?? chat.hasPendingPlan) === true;
    const working = state.activeStreamingChatIds.has(key) || chat.backgroundTaskCount > 0;
    return `${key}=${needsYou ? 1 : 0}${working ? 1 : 0}`;
  }).join('|'));
  const flags = useMemo(() => {
    const map = new Map<string, ChatInboxFlags>();
    for (const entry of signature ? signature.split('|') : []) {
      const at = entry.lastIndexOf('=');
      const bits = entry.slice(at + 1);
      map.set(entry.slice(0, at), { needsYou: bits[0] === '1', working: bits[1] === '1' });
    }
    return map;
  }, [signature]);
  return useCallback(
    (workspaceId: string, chatId: string) => flags.get(chatStreamKey(workspaceId, chatId)) ?? NO_FLAGS,
    [flags],
  );
}
