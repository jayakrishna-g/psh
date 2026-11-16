/**
 * Compatibility helpers for per-pane ChatDock state.
 *
 * Data ownership lives in `chat-ui-store.ts` (Zustand + persist). These
 * functions keep the existing dock call sites small and make imperative dock
 * actions possible without turning the Dockview API refs into persisted state.
 */

import type { DockviewApi } from 'dockview';
import { useChatUiStore } from './chat-ui-store';
import type { ChatSidePanelState, PaneState } from './chat-ui-store';

export type { ChatSidePanelState, PaneState, PaneToolId } from './chat-ui-store';

export function getPaneState(paneId: string): PaneState | null {
  return useChatUiStore.getState().getPaneState(paneId);
}

export function getAllPaneStates(): Record<string, PaneState> {
  return useChatUiStore.getState().getAllPaneStates();
}

/**
 * The pane currently hosting a chat, if it is open.
 *
 * Lets an agent-originated surface command land in the pane that belongs to the
 * chat it came from, rather than whichever pane the user happens to be looking
 * at. The chat is identified by the runtime from its own routing headers, so —
 * unlike a pane id passed as a tool argument — the model cannot point it at
 * someone else's chat.
 */
export function getPaneIdForChat(workspaceId: string, chatId: string): string | null {
  const panes = Object.entries(getAllPaneStates());
  const match = panes.find(
    ([, state]) => state.workspaceId === workspaceId && state.chatId === chatId,
  );
  return match?.[0] ?? null;
}

export function setPaneState(paneId: string, state: PaneState): void {
  useChatUiStore.getState().setPaneState(paneId, state);
}

export function patchPaneState(paneId: string, patch: Partial<PaneState>): void {
  useChatUiStore.getState().patchPaneState(paneId, patch);
}

export function removePaneState(paneId: string): void {
  useChatUiStore.getState().removePaneState(paneId);
}

/**
 * Keeps the states of a dock's panes only as long as the dock. The chat dock
 * opens fresh panes on every mount and never restores earlier ones, so once
 * it goes (the route leaves the chat, which disposes its panels without
 * removing them) their states would never be read again. Returns the release,
 * for the dock's unmount.
 */
export function bindPaneStatesToDock(
  api: Pick<DockviewApi, 'onDidAddPanel' | 'onDidRemovePanel'>,
): () => void {
  const paneIds = new Set<string>();
  const listeners = [
    api.onDidAddPanel((panel) => paneIds.add(panel.id)),
    api.onDidRemovePanel((panel) => paneIds.delete(panel.id)),
  ];
  return () => {
    listeners.forEach((listener) => listener.dispose());
    for (const paneId of paneIds) removePaneState(paneId);
    paneIds.clear();
  };
}

export function getChatSidePanelState(workspaceId: string, chatId: string): ChatSidePanelState | null {
  return useChatUiStore.getState().getChatSidePanelState(workspaceId, chatId);
}

export function patchChatSidePanelState(
  workspaceId: string,
  chatId: string,
  patch: Partial<ChatSidePanelState>,
): void {
  useChatUiStore.getState().patchChatSidePanelState(workspaceId, chatId, patch);
}

export function clearChatSidePanelState(workspaceId: string, chatId: string): void {
  useChatUiStore.getState().clearChatSidePanelState(workspaceId, chatId);
}

export function newPaneId(): string {
  return `pane-${Math.random().toString(36).slice(2, 10)}`;
}
