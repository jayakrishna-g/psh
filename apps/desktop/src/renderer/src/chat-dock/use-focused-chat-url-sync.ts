import { useEffect } from 'react';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import type { DockviewApi } from 'dockview';
import { getPaneState } from './conversation-pane-state-store';
import { getChatDockApi, openChatPanel } from './dock-actions';
import type { ChatPanelParams } from './dock-actions';
import { registerActivePanelSync } from './active-panel-sync';
import { focusedHostedChat, onWorkbenchFocusedChatChange } from './workbench-chat-tabs';
import { useActiveChatStore } from '@/state/active-chat-store';

/**
 * The chat a pane is showing: its own, or — while its side panel is full
 * screen — the other chat whose workbench tab the reader is on.
 */
function paneChat(panel: { id: string; params?: unknown }): { workspaceId: string | null; chatId: string | null } {
  const hosted = focusedHostedChat(panel.id);
  if (hosted) return hosted;
  const paneParams = panel.params as ChatPanelParams | undefined;
  const fromState = getPaneState(panel.id);
  return {
    workspaceId: paneParams?.workspaceId ?? fromState?.workspaceId ?? null,
    chatId: paneParams?.chatId ?? fromState?.chatId ?? null,
  };
}

/**
 * Two-way sync between the outer ChatDock's active panel and the chat URL:
 *
 *   - URL → dock: when the route resolves a `(workspaceId, chatId)` pair,
 *     ensure a panel exists for it and focus it.
 *   - dock → URL: when the user activates a different chat panel, update
 *     the URL to match (without disturbing the rest of the dock).
 *
 * Non-focused panels keep their `chatId` locally; they don't participate in
 * URL history.
 */
export function useFocusedChatUrlSync(api: DockviewApi | null, visible: boolean, workspaceIds: readonly string[]): void {
  const navigate = useNavigate();
  const params = useRouterState({
    select: (s) => {
      const chatMatch = s.matches.find(
        (m) => m.routeId === '/_app/workspace/$workspaceId/chat/$chatId',
      );
      const p = (chatMatch?.params ?? {}) as { workspaceId?: string; chatId?: string };
      return {
        workspaceId: p.workspaceId ?? null,
        chatId: p.chatId ?? null,
      };
    },
  });
  const ownsRoute = visible && !!params.workspaceId && workspaceIds.includes(params.workspaceId);

  // URL → dock
  useEffect(() => {
    if (!api || !ownsRoute) return;
    const { workspaceId, chatId } = params;
    if (!workspaceId || !chatId) return;
    const activePanel = api.activePanel;
    const active = activePanel ? paneChat(activePanel) : null;
    if (active?.workspaceId === workspaceId && active.chatId === chatId) return;
    openChatPanel(workspaceId, chatId);
  }, [api, ownsRoute, params.chatId, params.workspaceId]);

  // dock → URL + dock → active-chat store
  useEffect(() => {
    if (!api || !ownsRoute) return;
    const setActive = useActiveChatStore.getState().setActive;
    const syncActivePanel = (panel: typeof api.activePanel) => {
      if (getChatDockApi() !== api) return;
      if (!panel) {
        setActive(null, null);
        return;
      }
      const { workspaceId, chatId } = paneChat(panel);
      // Always update the store — sidebar reads from here for highlight state,
      // independent of URL navigation.
      if (workspaceId && !workspaceIds.includes(workspaceId)) return;
      setActive(workspaceId, chatId);
      if (!workspaceId || !chatId) return;
      // Avoid pushing duplicate history entries when the URL already matches.
      if (workspaceId === params.workspaceId && chatId === params.chatId) return;
      navigate({
        to: '/workspace/$workspaceId/chat/$chatId',
        params: { workspaceId, chatId },
        replace: true,
      });
    };
    const stopPanelSync = registerActivePanelSync(api, syncActivePanel);
    // Switching chat tabs in a full-screen workbench changes the pane's chat
    // without changing the dock's active panel.
    const stopTabSync = onWorkbenchFocusedChatChange((paneId) => {
      if (api.activePanel?.id === paneId) syncActivePanel(api.activePanel);
    });
    return () => {
      stopPanelSync();
      stopTabSync();
    };
  }, [api, navigate, ownsRoute, params.chatId, params.workspaceId, workspaceIds]);
}
