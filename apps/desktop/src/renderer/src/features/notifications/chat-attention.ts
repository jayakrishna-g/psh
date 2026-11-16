import type { PendingInteraction } from '@/lib/desktop-stream-manager';
import { pendingInteractionNeed } from '@/features/chat/lib/pending-interaction';
import { isChatActivityUnread, type ChatActivity } from '@/state/unread-chats-store';
import {
  isAttentionCategory,
  resolveChatNotificationCategory,
  type ChatNotificationCategory,
} from './notification-ui-state';

/** Stream-store key separator (see `chatStreamKey`). */
const KEY_SEPARATOR = '\u001f';

export type ChatAttentionItem = {
  workspaceId: string;
  chatId: string;
  category: ChatNotificationCategory;
  title: string | null;
  /** When an unseen reply landed; null for live states. */
  occurredAt: number | null;
};

export type ChatAttentionSources = {
  /** Live maps from the chat stream store, keyed by `chatStreamKey`. */
  workingByChatId: Readonly<Record<string, boolean>>;
  pendingDeferredByChatId: Readonly<Record<string, PendingInteraction | null | undefined>>;
  planReviewStateByChatId: Readonly<Record<string, boolean | null | undefined>>;
  chatsById: Readonly<Record<string, { title?: string | null } | null | undefined>>;
  /** Persisted unread completions, keyed by chat id. */
  activities: Readonly<Record<string, ChatActivity>>;
  focused: { workspaceId: string | null; chatId: string | null };
};

export type ChatAttentionCounts = {
  /** Blocked on the user: approval, question, or plan review. */
  needsYou: number;
  running: number;
  unread: number;
};

function splitStreamKey(key: string): { workspaceId: string; chatId: string } | null {
  const index = key.indexOf(KEY_SEPARATOR);
  if (index <= 0 || index === key.length - 1) return null;
  return { workspaceId: key.slice(0, index), chatId: key.slice(index + 1) };
}

/**
 * Every chat that currently deserves an indicator, resolved with the same
 * precedence as the sidebar dot. Live state only exists for chats hydrated
 * this session; unseen outcomes persist across restarts.
 */
export function collectChatAttention(sources: ChatAttentionSources): ChatAttentionItem[] {
  const candidates = new Map<string, { workspaceId: string; chatId: string }>();
  const chatIdsWithLiveState = new Map<string, string>();
  for (const map of [
    sources.workingByChatId,
    sources.pendingDeferredByChatId,
    sources.planReviewStateByChatId,
  ]) {
    for (const key of Object.keys(map)) {
      const parts = splitStreamKey(key);
      if (!parts) continue;
      candidates.set(key, parts);
      chatIdsWithLiveState.set(parts.chatId, key);
    }
  }
  for (const [chatId, activity] of Object.entries(sources.activities)) {
    if (!isChatActivityUnread(activity)) continue;
    // Legacy entries have no workspace; place them only if a live key does.
    const workspaceId = activity.workspaceId
      ?? splitStreamKey(chatIdsWithLiveState.get(chatId) ?? '')?.workspaceId
      ?? null;
    if (!workspaceId) continue;
    candidates.set(`${workspaceId}${KEY_SEPARATOR}${chatId}`, { workspaceId, chatId });
  }

  const items: ChatAttentionItem[] = [];
  for (const [key, { workspaceId, chatId }] of candidates) {
    const need = pendingInteractionNeed(sources.pendingDeferredByChatId[key]);
    const activity = sources.activities[chatId];
    const unread = Boolean(activity)
      && (activity.workspaceId === null || activity.workspaceId === workspaceId)
      && isChatActivityUnread(activity);
    const category = resolveChatNotificationCategory({
      needsApproval: need !== null,
      needsAnswer: need === 'answer',
      isStreaming: sources.workingByChatId[key] === true,
      planReady: sources.planReviewStateByChatId[key] === true,
      hasUnreadCompletion: unread,
      isFocused: sources.focused.workspaceId === workspaceId && sources.focused.chatId === chatId,
    });
    if (!category) continue;
    items.push({
      workspaceId,
      chatId,
      category,
      title: sources.chatsById[key]?.title?.trim() || activity?.chatTitle || null,
      occurredAt: unread ? activity?.lastCompletedAt ?? null : null,
    });
  }
  return items;
}

export function countChatAttention(
  items: readonly ChatAttentionItem[],
  workspaceId?: string,
): ChatAttentionCounts {
  const counts: ChatAttentionCounts = { needsYou: 0, running: 0, unread: 0 };
  for (const item of items) {
    if (workspaceId !== undefined && item.workspaceId !== workspaceId) continue;
    if (isAttentionCategory(item.category)) counts.needsYou += 1;
    else if (item.category === 'streaming') counts.running += 1;
    else if (item.category === 'turn.completed') counts.unread += 1;
  }
  return counts;
}

const CATEGORY_RANK: Record<ChatNotificationCategory, number> = {
  'approval.required': 0,
  'question.pending': 1,
  'plan.ready': 2,
  streaming: 3,
  'turn.completed': 4,
};

/** Most urgent first; within a category, most recent outcome first. */
export function sortChatAttention(items: readonly ChatAttentionItem[]): ChatAttentionItem[] {
  return [...items].sort((left, right) => (
    CATEGORY_RANK[left.category] - CATEGORY_RANK[right.category]
    || (right.occurredAt ?? 0) - (left.occurredAt ?? 0)
    || (left.title ?? '').localeCompare(right.title ?? '')
  ));
}
