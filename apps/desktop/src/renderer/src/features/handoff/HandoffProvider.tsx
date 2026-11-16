import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

import { useActiveSpace } from '@/providers/space-provider';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { HandoffDialog } from './components/HandoffDialog';
import { canHandOffWorkspace, projectlessKey } from './lib/handoff-availability';

type Handoff = {
  canHandOff: (workspaceId: string) => boolean;
  openHandoff: (workspaceId: string, chatId: string) => void;
};
const Context = createContext<Handoff | null>(null);

/** One hand-off dialog for the main window: the chat title menu and the sidebar both open it. */
export function HandoffProvider({ children }: { children: ReactNode }) {
  // Hand-off is an experiment of its own; it also needs a second (SSH) Space.
  const { spaces } = useActiveSpace();
  const { data: workspaces = [] } = useWorkspaces();
  const [chat, setChat] = useState<{ workspaceId: string; chatId: string } | null>(null);
  const available = spaces.length > 1;
  // Keyed on the projectless ids, not the list, which is rebuilt whenever a
  // project's git state refreshes: every sidebar row reads this context.
  const projectless = projectlessKey(workspaces);
  const canHandOff = useCallback((workspaceId: string) => (
    canHandOffWorkspace(available, projectless, workspaceId)
  ), [available, projectless]);
  const openHandoff = useCallback((workspaceId: string, chatId: string) => setChat({ workspaceId, chatId }), []);
  const value = useMemo(() => ({ canHandOff, openHandoff }), [canHandOff, openHandoff]);
  return <Context.Provider value={value}>
    {children}
    {chat && <HandoffDialog key={`${chat.workspaceId}:${chat.chatId}`} workspaceId={chat.workspaceId} chatId={chat.chatId}
      onClose={() => setChat(null)} />}
  </Context.Provider>;
}

/** Null outside the main window (the Pet, auxiliary windows): they never offer hand-off. */
export function useHandoff(): Handoff | null {
  return useContext(Context);
}
