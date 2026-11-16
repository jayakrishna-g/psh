/**
 * ChatSessionContext — exposes the current pane/chat/workspace identifiers to
 * deep descendants that can't receive them as props.
 *
 * The motivating consumer is the markdown link handler in
 * `markdown-response.tsx`: its `components` object (incl. the `a` renderer) is
 * hoisted to module scope so Streamdown's per-block memoization stays intact,
 * which means it has no access to React props. Reading this context instead
 * keeps the `components` object referentially stable (so the memoization is
 * preserved) while still letting the handler route link clicks to the right
 * pane's integrated browser / file viewer.
 *
 * The context value only changes on a pane/chat switch — never per streaming
 * token — so consumers don't re-render during a stream.
 */

import React, { createContext, useContext, useMemo, type ReactNode } from 'react';

export type ChatSession = {
  /** Owning conversation pane, when hosted inside a dock. Absent for
   *  standalone mounts (early bootstrap / test harnesses) — consumers should
   *  fall back gracefully (e.g. open links in the OS browser). */
  paneId?: string;
  chatId: string;
  workspaceId: string;
  /** Filesystem root of the chat's workspace, used to resolve absolute file
   *  links to workspace-relative paths. Null when unknown. */
  workspaceRoot: string | null;
};

const ChatSessionContext = createContext<ChatSession | null>(null);

/** Returns the current chat session, or `null` outside a provider. */
export function useChatSession(): ChatSession | null {
  return useContext(ChatSessionContext);
}

export function ChatSessionProvider({
  paneId,
  chatId,
  workspaceId,
  workspaceRoot,
  children,
}: ChatSession & { children: ReactNode }) {
  const value = useMemo<ChatSession>(
    () => ({ paneId, chatId, workspaceId, workspaceRoot }),
    [paneId, chatId, workspaceId, workspaceRoot],
  );
  return (
    <ChatSessionContext.Provider value={value}>
      {children}
    </ChatSessionContext.Provider>
  );
}
