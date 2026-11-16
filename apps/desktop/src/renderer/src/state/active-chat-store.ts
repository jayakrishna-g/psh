/**
 * Active + opened chat tracker. Source of truth for:
 *   - which chat the user is currently focused on (`chatId`, `workspaceId`)
 *   - which workspace/chat pairs are open in any pane (`openedChatKeys`)
 *   - which chat each pane is showing (`shownChatKeys`)
 *
 * All are fed by ChatDock lifecycle events. The sidebar reads from this
 * store for highlight state instead of parsing the URL — URLs still drive
 * deep-linking, but they aren't the canonical state for active selection.
 *
 * Keeping it tiny: one slice, no devtools or persist middleware. The pane
 * state and dock layout persist in the chat UI store independently; this store
 * is purely runtime.
 */

import { create } from 'zustand';
import { chatStreamKey } from '@/features/chat/state/chat-stream-store';

type ChatRef = { workspaceId: string; chatId: string };

/** `next`, or `current` when it holds the same keys: subscribers skip a no-op sync. */
function sameOrNext<T>(current: ReadonlySet<T>, next: Set<T>): ReadonlySet<T> {
  if (current.size !== next.size) return next;
  for (const key of next) if (!current.has(key)) return next;
  return current;
}

type ActiveChatState = {
  /** Currently focused chat (one at a time). */
  workspaceId: string | null;
  chatId: string | null;
  /**
   * Every chat mounted right now (multiple at a time): each pane's own, and
   * the chat tabs of a full-screen workbench, shown or not.
   */
  openedChatIds: ReadonlySet<string>;
  /** Workspace-scoped identities used by runtime streaming and collision-safe UI state. */
  openedChatKeys: ReadonlySet<string>;
  /**
   * The chat each pane is showing: its own, or in a full-screen workbench
   * the chat tab the reader is on. The sidebar highlights these rows, so
   * split panes light one row each and a full-screen workspace only one.
   */
  shownChatKeys: ReadonlySet<string>;
  /**
   * Workspaces a pane is showing in full screen — the pane is the whole
   * workspace, its chats are workbench tabs. The sidebar marks their rows.
   */
  fullScreenWorkspaceIds: ReadonlySet<string>;

  setActive: (workspaceId: string | null, chatId: string | null) => void;
  setOpenedChats: (
    chats: Iterable<ChatRef>,
    fullScreenWorkspaceIds?: Iterable<string>,
    /** Defaults to every opened chat. */
    shownChats?: Iterable<ChatRef>,
  ) => void;
  clear: () => void;
};

const keyOf = ({ workspaceId, chatId }: ChatRef) => chatStreamKey(workspaceId, chatId);

export const useActiveChatStore = create<ActiveChatState>((set, get) => ({
  workspaceId: null,
  chatId: null,
  openedChatIds: new Set<string>(),
  openedChatKeys: new Set<string>(),
  shownChatKeys: new Set<string>(),
  fullScreenWorkspaceIds: new Set<string>(),
  setActive: (workspaceId, chatId) => set({ workspaceId, chatId }),
  setOpenedChats: (chats, fullScreenWorkspaceIds = [], shownChats) => {
    const entries = [...chats];
    const current = get();
    set({
      openedChatIds: sameOrNext(current.openedChatIds, new Set(entries.map(({ chatId }) => chatId))),
      openedChatKeys: sameOrNext(current.openedChatKeys, new Set(entries.map(keyOf))),
      shownChatKeys: sameOrNext(current.shownChatKeys, new Set([...(shownChats ?? entries)].map(keyOf))),
      fullScreenWorkspaceIds: sameOrNext(current.fullScreenWorkspaceIds, new Set(fullScreenWorkspaceIds)),
    });
  },
  clear: () => set({
    workspaceId: null,
    chatId: null,
    openedChatIds: new Set(),
    openedChatKeys: new Set(),
    shownChatKeys: new Set(),
    fullScreenWorkspaceIds: new Set(),
  }),
}));
