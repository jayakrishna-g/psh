/**
 * Compatibility helpers for outer ChatDock layout persistence.
 *
 * The backing store is `chat-ui-store.ts`; this module preserves the small
 * load/save API used by ChatDock while removing ad hoc localStorage access.
 */

import type { SerializedDockview } from 'dockview';
import { useChatUiStore } from './chat-ui-store';

export function loadChatDockLayout(): SerializedDockview | null {
  return useChatUiStore.getState().chatDockLayout;
}

export function saveChatDockLayout(data: SerializedDockview): void {
  useChatUiStore.getState().setChatDockLayout(data);
}

export function clearChatDockLayout(): void {
  useChatUiStore.getState().clearChatDockLayout();
}
