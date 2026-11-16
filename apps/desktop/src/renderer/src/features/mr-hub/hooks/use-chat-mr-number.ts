import { useCallback, useSyncExternalStore } from 'react';
import { useOptionalSpaceNavigation } from '@/features/spaces/SpaceNavigationProvider';
import { useActiveSpace } from '@/providers/space-provider';
import { mrChatSessionKey } from '../lib/mr-chat-session';

/**
 * The merge request a chat is rooted on, for the sidebar's badge beside the
 * branch (T3 Code's "#7723"). Read from the MR chat session, which already
 * holds it for chats opened from the MR hub; a plain chat has none, and no
 * request is made for it.
 */
export function useChatMrNumber(workspaceId: string, chatId: string): number | null {
  const mrChatSession = useOptionalSpaceNavigation()?.mrChatSession;
  const { spaces } = useActiveSpace();
  const space = spaces.find((candidate) => candidate.workspaceIds.includes(workspaceId));
  const key = space ? mrChatSessionKey({ spaceId: space.id, workspaceId, chatId }) : '';
  const subscribe = useCallback((notify: () => void) => mrChatSession?.subscribe(notify) ?? (() => {}), [mrChatSession]);
  const read = useCallback(
    () => (key ? mrChatSession?.getState().entries.get(key)?.context?.iid ?? null : null),
    [mrChatSession, key],
  );
  return useSyncExternalStore(subscribe, read, read);
}
