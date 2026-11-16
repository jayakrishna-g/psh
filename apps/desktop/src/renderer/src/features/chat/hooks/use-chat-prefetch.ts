import { useEffect } from 'react';
import { desktopStreamRegistry, type DesktopChatTarget } from '@/lib/desktop-stream-manager';
import { isChatActivityUnread, useUnreadChatsStore } from '@/state/unread-chats-store';
import { prefetchChat } from './use-chat-hydration';

/**
 * Chats loaded ahead per session. A prefetch joins the chat's room, which then
 * stays joined for the session like any opened chat, so the number is kept
 * small: chats that are unread or wait on the reader are few at a time.
 */
export const ATTENTION_PREFETCH_LIMIT = 8;

export type ListedChat = { workspaceId: string; chatId: string; runtimeUrl: string | null };

/**
 * The listed chats the reader is likely to open next: those with an unread
 * reply and those waiting on them (an approval, a question, a plan).
 */
export function chatsWantingAttention(
  rows: readonly ListedChat[],
  isUnread: (chatId: string) => boolean,
  needsYou: (workspaceId: string, chatId: string) => boolean,
): DesktopChatTarget[] {
  return rows.flatMap((row) => (
    row.runtimeUrl && (isUnread(row.chatId) || needsYou(row.workspaceId, row.chatId))
      ? [{ workspaceId: row.workspaceId, chatId: row.chatId, runtimeUrl: row.runtimeUrl }]
      : []
  ));
}

const FIELD = '\u001f';

/**
 * Load the listed chats that want the reader's attention while the app is
 * idle, one at a time and at most `ATTENTION_PREFETCH_LIMIT` a session.
 */
export function useAttentionChatPrefetch(
  rows: readonly ListedChat[],
  needsYou: (workspaceId: string, chatId: string) => boolean,
): void {
  // One string, so the list re-renders only when a chat's unread state flips.
  const unread = useUnreadChatsStore((state) => rows
    .filter((row) => isChatActivityUnread(state.activities[row.chatId]))
    .map((row) => row.chatId)
    .join(FIELD));
  const unreadIds = new Set(unread ? unread.split(FIELD) : []);
  const signature = chatsWantingAttention(rows, (chatId) => unreadIds.has(chatId), needsYou)
    .map((target) => `${target.runtimeUrl}${FIELD}${target.workspaceId}${FIELD}${target.chatId}`)
    .join('\n');
  // The effect runs on which chats these are and reads them back from it.
  useEffect(() => {
    if (!signature) return;
    for (const line of signature.split('\n')) {
      const [runtimeUrl, workspaceId, chatId] = line.split(FIELD) as [string, string, string];
      queueIdlePrefetch({ runtimeUrl, workspaceId, chatId });
    }
  }, [signature]);
}

const idleQueue: DesktopChatTarget[] = [];
const idleQueued = new Set<string>();
let idleStarted = 0;
let idleScheduled = false;
// The session the budget belongs to: a sign-out starts a new one.
let idleSession = desktopStreamRegistry.getSessionGeneration();

function queueIdlePrefetch(target: DesktopChatTarget): void {
  const session = desktopStreamRegistry.getSessionGeneration();
  if (session !== idleSession) {
    idleSession = session;
    idleQueue.length = 0;
    idleQueued.clear();
    idleStarted = 0;
  }
  const key = `${target.workspaceId}${FIELD}${target.chatId}`;
  if (idleQueued.has(key) || idleStarted + idleQueue.length >= ATTENTION_PREFETCH_LIMIT) return;
  idleQueued.add(key);
  idleQueue.push(target);
  scheduleIdleWork();
}

function scheduleIdleWork(): void {
  if (idleScheduled || idleQueue.length === 0) return;
  idleScheduled = true;
  const run = () => {
    idleScheduled = false;
    const next = idleQueue.shift();
    if (!next) return;
    idleStarted += 1;
    void prefetchChat(next).finally(scheduleIdleWork);
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 3_000 });
  else setTimeout(run, 200);
}

export function resetAttentionPrefetchForTests(): void {
  idleSession = desktopStreamRegistry.getSessionGeneration();
  idleQueue.length = 0;
  idleQueued.clear();
  idleStarted = 0;
  idleScheduled = false;
}
