import { chatStreamKey } from '@/features/chat/state/chat-stream-store';

/** A chat row is lit while a pane shows it (`shownChatKeys` of the active-chat store). */
export function shouldHighlightChatRow(
  isChatRoute: boolean,
  shownChatKeys: ReadonlySet<string>,
  workspaceId: string,
  chatId: string,
): boolean {
  return isChatRoute && shownChatKeys.has(chatStreamKey(workspaceId, chatId));
}

/**
 * A workspace row carries a quiet full-screen mark while a pane shows the
 * workspace in full screen, whose chat rows light only the tab it is on.
 */
export function showsFullScreenMark(
  isChatRoute: boolean,
  fullScreenWorkspaceIds: ReadonlySet<string>,
  workspaceId: string,
): boolean {
  return isChatRoute && fullScreenWorkspaceIds.has(workspaceId);
}

// ── Inbox ────────────────────────────────────────────────────────────────────

/**
 * The flat chat list's shelves, in order: what needs the user, what is
 * running, what they pinned, everything else, what they snoozed, then what
 * they marked done (T3 Code's Settled).
 */
export type InboxShelf = 'needs-you' | 'working' | 'pinned' | 'recent' | 'snoozed' | 'done';

export const INBOX_SHELF_ORDER: readonly InboxShelf[] = ['needs-you', 'working', 'pinned', 'recent', 'snoozed', 'done'];

/**
 * Whether the user marked a chat done and nothing has happened in it since.
 * The runtime writes `extra.done_at` without touching `updated_at`, so any
 * later activity (a turn, a rename) moves `updated_at` past it and the chat
 * comes back to the inbox on its own.
 */
export function isChatDone(chat: { extra?: Record<string, unknown> | null; updated_at?: string | null }): boolean {
  const doneAt = chat.extra?.done_at;
  if (typeof doneAt !== 'string' || !doneAt) return false;
  const done = Date.parse(doneAt);
  if (Number.isNaN(done)) return false;
  const updated = chat.updated_at ? Date.parse(chat.updated_at) : Number.NaN;
  return Number.isNaN(updated) || done >= updated;
}

/** Which shelf a chat sits on; attention outranks a snooze, a snooze outranks Done, Done outranks a pin. */
export function inboxShelfFor(state: {
  needsYou: boolean;
  working: boolean;
  pinned: boolean;
  done: boolean;
  snoozed?: boolean;
}): InboxShelf {
  if (state.needsYou) return 'needs-you';
  if (state.working) return 'working';
  if (state.snoozed) return 'snoozed';
  if (state.done) return 'done';
  if (state.pinned) return 'pinned';
  return 'recent';
}

/** Rows split onto their shelves in shelf order, each keeping the list's order; empty shelves drop out. */
export function groupIntoShelves<T>(
  rows: readonly T[],
  shelfOf: (row: T) => InboxShelf,
): Array<{ shelf: InboxShelf; rows: T[] }> {
  const byShelf = new Map<InboxShelf, T[]>();
  for (const row of rows) {
    const shelf = shelfOf(row);
    const list = byShelf.get(shelf);
    if (list) list.push(row);
    else byShelf.set(shelf, [row]);
  }
  return INBOX_SHELF_ORDER.flatMap((shelf) => {
    const shelfRows = byShelf.get(shelf);
    return shelfRows ? [{ shelf, rows: shelfRows }] : [];
  });
}
