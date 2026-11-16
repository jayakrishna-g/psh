import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useOptionalSpaceNavigation } from '@/features/spaces/SpaceNavigationProvider';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { queryKeys } from '@/lib/query-keys';
import type { SpacesSnapshot } from '@shared/space-types';
import { mrChatSessionKey } from '../lib/mr-chat-session';
import type { MrChatActionLease } from '../lib/mr-chat-dispatcher';

/** A retained chat reads its owning Space, not whichever machine is active. */
export function useMrChatContext(workspaceId: string, chatId: string, runtimeUrl?: string | null) {
  const navigation = useOptionalSpaceNavigation();
  const mrChatSession = navigation?.mrChatSession;
  const { spaces, activeSpace, isReady } = useActiveSpace();
  const accountId = useUser()?.id;
  const visible = useConversationVisible();
  const queryClient = useQueryClient();
  const space = spaces.find(candidate => candidate.workspaceIds.includes(workspaceId));
  const key = space ? mrChatSessionKey({ spaceId: space.id, workspaceId, chatId }) : '';
  // Pet/auxiliary ChatShells have no main-window MR session. Keep hook order
  // stable without creating a shared fallback session or navigation owner.
  const subscribe = useCallback((notify: () => void) => mrChatSession?.subscribe(notify) ?? (() => {}), [mrChatSession]);
  const getEntry = useCallback(() => mrChatSession?.getState().entries.get(key), [mrChatSession, key]);
  const savedEntry = useSyncExternalStore(subscribe, getEntry, getEntry);
  const entry = savedEntry && mrChatSession?.getState().isCredentialCurrent(savedEntry) ? savedEntry : undefined;
  const enabled = Boolean(entry && accountId && isReady && visible && space?.connected
    && space.id === activeSpace.id && runtimeUrl && runtimeUrl === space.runtimeUrl);
  const lifetime = useMemo(() => ({ mounted: false }), [mrChatSession, key, enabled, space?.generation, runtimeUrl]);
  const current = useRef(lifetime); current.current = lifetime;
  useLayoutEffect(() => { lifetime.mounted = true; return () => { lifetime.mounted = false; }; }, [lifetime]);
  const capture = (): MrChatActionLease | null => {
    if (!navigation || !mrChatSession) return null;
    const selectionIsCurrent = navigation.captureSelection();
    const isCurrent = () => {
      const snapshot = queryClient.getQueryData<SpacesSnapshot>(queryKeys.accountSpaces(accountId));
      const live = snapshot?.spaces.find(candidate => candidate.id === space?.id);
      return Boolean(enabled && entry && mrChatSession.getState().isCredentialCurrent(entry)
        && lifetime.mounted && current.current === lifetime && selectionIsCurrent()
        && live?.connected && snapshot?.activeSpaceId === space?.id
        && live.generation === space?.generation && live.runtimeUrl === runtimeUrl
        && live.workspaceIds.includes(workspaceId));
    };
    if (!isCurrent() || !entry || !space || !accountId || !runtimeUrl) return null;
    return { session: mrChatSession, key, entry, isCurrent, queryClient,
      owner: { accountId, spaceId: space.id, runtimeUrl, generation: space.generation },
      target: { workspaceId, chatId, runtimeUrl } };
  };
  return { context: entry?.context ?? null, entry, enabled, capture };
}
