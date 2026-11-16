/**
 * Renderer state that follows a project to a new workspace id.
 *
 * When the runtime folds a project into another workspace (issue #335), main
 * renames its record and tells the renderers which ids moved. Pins, expanded
 * rows, recent chats, snoozes, unread cursors, composer drafts and side panels
 * are kept in renderer storage under the project's id; left on the old one, a
 * pinned project loses its pin, an unsent draft disappears and its chats'
 * unread marks never clear.
 */

import { useChatUiStore } from '@/chat-dock/chat-ui-store';
import { useRecentChatsStore, type RecentChat } from '@/features/chat/state/recent-chats';
import { useChatSnoozeStore } from '@/state/chat-snooze-store';
import { useSidebarUiStore } from '@/state/sidebar-ui-store';
import { useUnreadChatsStore } from '@/state/unread-chats-store';

export type WorkspaceMove = { from: string; to: string };

/** Ids with each move applied in order, first occurrence kept; the same array when none moved. */
export function renameWorkspaceIds(ids: readonly string[], moves: readonly WorkspaceMove[]): readonly string[] {
  let next = ids;
  for (const { from, to } of moves) {
    if (!next.includes(from)) continue;
    next = [...new Set(next.map((id) => (id === from ? to : id)))];
  }
  return next;
}

/** Snoozes keyed `workspaceId:chatId`, re-keyed; the later end wins a clash. Same object when none moved. */
export function renameSnoozeKeys(
  until: Record<string, number>,
  moves: readonly WorkspaceMove[],
): Record<string, number> {
  let next = until;
  for (const { from, to } of moves) {
    const prefix = `${from}:`;
    if (!Object.keys(next).some((key) => key.startsWith(prefix))) continue;
    const renamed: Record<string, number> = {};
    for (const [key, at] of Object.entries(next)) {
      const target = key.startsWith(prefix) ? `${to}:${key.slice(prefix.length)}` : key;
      renamed[target] = Math.max(renamed[target] ?? at, at);
    }
    next = renamed;
  }
  return next;
}

/** Recent chats moved to the new id, duplicates dropped; the same array when none moved. */
export function renameRecentChats(
  chats: readonly RecentChat[],
  moves: readonly WorkspaceMove[],
): readonly RecentChat[] {
  let next = chats;
  for (const { from, to } of moves) {
    if (!next.some((chat) => chat.workspaceId === from)) continue;
    const seen = new Set<string>();
    next = next
      .map((chat) => (chat.workspaceId === from ? { ...chat, workspaceId: to } : chat))
      .filter((chat) => {
        const key = `${chat.workspaceId}\u0000${chat.chatId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }
  return next;
}

/** Something else in the renderer that keys live state by project id (open dock panels). */
export type WorkspaceMoveHandler = (from: string, to: string) => void;

function realMoves(moves: readonly WorkspaceMove[]): WorkspaceMove[] {
  return moves.filter(({ from, to }) => from && to && from !== to);
}

/** The synchronous part: every store except the per-account unread cursors. */
export function carryWorkspaceMovesNow(
  moves: readonly WorkspaceMove[],
  handlers: readonly WorkspaceMoveHandler[] = [],
): WorkspaceMove[] {
  const real = realMoves(moves);
  if (real.length === 0) return real;

  for (const { from, to } of real) {
    for (const handler of handlers) handler(from, to);
  }

  const sidebar = useSidebarUiStore.getState();
  const pinnedWorkspaceIds = renameWorkspaceIds(sidebar.pinnedWorkspaceIds, real);
  const expandedWorkspaceIds = renameWorkspaceIds(sidebar.expandedWorkspaceIds, real);
  if (pinnedWorkspaceIds !== sidebar.pinnedWorkspaceIds || expandedWorkspaceIds !== sidebar.expandedWorkspaceIds) {
    useSidebarUiStore.setState({
      pinnedWorkspaceIds: [...pinnedWorkspaceIds],
      expandedWorkspaceIds: [...expandedWorkspaceIds],
    });
  }

  const recent = useRecentChatsStore.getState().chats;
  const chats = renameRecentChats(recent, real);
  if (chats !== recent) useRecentChatsStore.setState({ chats });

  const snoozes = useChatSnoozeStore.getState().until;
  const until = renameSnoozeKeys(snoozes, real);
  if (until !== snoozes) useChatSnoozeStore.setState({ until });

  for (const { from, to } of real) useChatUiStore.getState().renameWorkspaceScopedUiState(from, to);
  return real;
}

/** The unread cursors' part, once this account's cursors are read in. */
async function carryUnreadCursors(moves: readonly WorkspaceMove[]): Promise<void> {
  if (moves.length === 0) return;
  await whenUnreadScopeReady();
  for (const { from, to } of moves) await useUnreadChatsStore.getState().renameWorkspace(from, to);
}

/** Apply moves to every renderer store that remembers projects by id. */
export async function carryWorkspaceMoves(
  moves: readonly WorkspaceMove[],
  handlers: readonly WorkspaceMoveHandler[] = [],
): Promise<void> {
  await carryUnreadCursors(carryWorkspaceMovesNow(moves, handlers));
}

/**
 * Unread cursors are kept per account and read in only once the signed-in
 * account is known; a rename before that would be dropped.
 */
function whenUnreadScopeReady(): Promise<void> {
  if (useUnreadChatsStore.getState().scopeReady) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useUnreadChatsStore.subscribe((state) => {
      if (!state.scopeReady) return;
      unsubscribe();
      resolve();
    });
  });
}

type WorkspaceMoveSource = {
  onWorkspacesMoved: (callback: (moves: WorkspaceMove[]) => void) => () => void;
  listWorkspaceMoves: () => Promise<WorkspaceMove[]>;
};

/**
 * Apply moves as main announces them, and replay the ones main kept, so a
 * move made while this renderer was not running (main starts the runtime
 * before any window, and can run without one) still reaches its storage.
 *
 * Order matters: a later move (B to C) applied before an earlier one (A to
 * B) would leave state on B. Announcements that arrive before the replay are
 * held and applied after it, every batch in arrival order; the unread
 * cursors, which wait for the account, follow in the same order on a chain
 * of their own so they never hold up the rest. Applying a move twice
 * changes nothing.
 */
export function installWorkspaceMoveReplay(
  source: WorkspaceMoveSource,
  handlers: readonly WorkspaceMoveHandler[] = [],
): () => void {
  let unread: Promise<void> = Promise.resolve();
  const apply = (moves: readonly WorkspaceMove[]) => {
    let real: WorkspaceMove[];
    try {
      real = carryWorkspaceMovesNow(moves, handlers);
    } catch (error) {
      console.warn('[workspace] could not carry renderer state to moved projects', error);
      return;
    }
    unread = unread
      .then(() => carryUnreadCursors(real))
      .catch((error: unknown) => {
        console.warn('[workspace] could not carry unread marks to moved projects', error);
      });
  };
  let held: WorkspaceMove[][] | null = [];
  const unsubscribe = source.onWorkspacesMoved((moves) => {
    if (held) held.push(moves);
    else apply(moves);
  });
  void source.listWorkspaceMoves()
    .catch((error: unknown) => {
      console.warn('[workspace] could not read earlier project moves', error);
      return [] as WorkspaceMove[];
    })
    .then((history) => {
      apply(history);
      const pending = held ?? [];
      held = null;
      for (const moves of pending) apply(moves);
    });
  return unsubscribe;
}
