/**
 * ChatProvider — provides chat state and actions to the renderer.
 *
 * State comes from DesktopStreamManager (renderer-side, no IPC on hot path).
 * Actions call the stream manager or HTTP API directly.
 */

import React, { createContext, useContext, useMemo, type ReactNode } from 'react';
import { desktopStreamManager, type DesktopChatTarget } from '@/lib/desktop-stream-manager';

// ---------------------------------------------------------------------------
// Elicitation actions (still needed by components)
// ---------------------------------------------------------------------------

type ElicitationAction = (
  target: DesktopChatTarget,
  elicitationId: string,
  action: 'accept' | 'decline' | 'cancel',
  content?: Record<string, unknown>,
) => void;

type ChatProviderActions = {
  respondToElicitation: ElicitationAction;
};

const ChatActionsContext = createContext<ChatProviderActions | null>(null);

export function useChatActions(): ChatProviderActions {
  const ctx = useContext(ChatActionsContext);
  if (!ctx) throw new Error('useChatActions must be used within ChatProvider');
  return ctx;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function ChatProvider({ children }: { children: ReactNode }) {
  const actions = useMemo<ChatProviderActions>(() => ({
    respondToElicitation: (target, elicitationId, action, content) => {
      desktopStreamManager.respondToElicitation(target, elicitationId, action, content);
    },
  }), []);

  return (
    <ChatActionsContext.Provider value={actions}>
      {children}
    </ChatActionsContext.Provider>
  );
}
