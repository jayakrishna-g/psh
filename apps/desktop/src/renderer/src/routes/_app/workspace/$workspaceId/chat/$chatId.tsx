import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/_app/workspace/$workspaceId/chat/$chatId')({
  component: WorkspaceChatRoute,
});

/**
 * Chat route — purely a URL anchor for the focused conversation pane.
 *
 * Hydration is owned by `ChatShell` itself via `useChatHydration`. Pane
 * focus / opening is owned by `ChatDock` via `useFocusedChatUrlSync`. So the
 * route renders nothing — the dock is mounted by the parent layout.
 */
function WorkspaceChatRoute() {
  return null;
}
