/**
 * A pane's full screen: its side panel expanded over the whole pane, with
 * the conversation moved into the workbench's tabs (workbench-chat-tabs.ts).
 * The top bar toggles it beside the side bar toggle.
 */

import { useCallback, useSyncExternalStore } from 'react';
import { getMiniDockHost } from './dock-actions';
import { isWorkbenchFullScreen, onWorkbenchFocusedChatChange } from './workbench-chat-tabs';

/** Enters or leaves the pane's full screen; a collapsed side panel opens into it. */
export function togglePaneFullScreen(paneId: string): void {
  const host = getMiniDockHost(paneId);
  if (!host) return;
  if (!host.isMaximized() && !host.isVisible()) host.setVisible(true);
  host.toggleMaximized();
}

/** Calls `onChange` whenever the pane may have entered or left full screen. */
export function subscribePaneFullScreen(paneId: string, onChange: () => void): () => void {
  // Entering or leaving full screen rebinds the pane's workbench, which
  // reports as a change of the chat it focuses (setWorkbenchMounted).
  return onWorkbenchFocusedChatChange((changed) => {
    if (changed === paneId) onChange();
  });
}

const noSubscription = () => () => {};

/** Whether the pane is full screen, kept current; false without a pane. */
export function usePaneFullScreen(paneId: string | null | undefined): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => (paneId ? subscribePaneFullScreen(paneId, onChange) : noSubscription()),
    [paneId],
  );
  const snapshot = useCallback(() => (paneId ? isWorkbenchFullScreen(paneId) : false), [paneId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
