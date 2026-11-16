import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getElectronAPI } from '@/lib/rpc';
import { chatStreamKey, useChatStreamStore } from '@/features/chat/state/chat-stream-store';
import { COORDINATOR_INTRO_TOUR_ID, shouldOpenCoordinatorIntro } from './coordinator-intro-policy';

const ONBOARDING_SESSION_KEY = ['feature-tours', 'onboarding-session'] as const;

/** Opens the intro by itself at most once per visit; callers may reopen it any time. */
export function useCoordinatorIntro(conversation: { workspaceId: string; chatId: string } | null) {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: ONBOARDING_SESSION_KEY,
    queryFn: () => getElectronAPI().getOnboardingSession(),
    staleTime: 30_000,
  });
  const seen = data ? Boolean(data.state.tours.seen[COORDINATOR_INTRO_TOUR_ID]) : undefined;
  const key = conversation ? chatStreamKey(conversation.workspaceId, conversation.chatId) : null;
  // ChatShell shows its empty state while history is still loading, so only a
  // hydrated conversation without messages counts as empty.
  const empty = useChatStreamStore(state => key !== null
    && state.hydrationByChatId[key]?.state === 'ready'
    && (state.messageArraysByChatId[key]?.length ?? 0) === 0);
  const [open, setOpen] = useState(false);
  const autoOpened = useRef(false);

  useEffect(() => {
    if (autoOpened.current || !shouldOpenCoordinatorIntro({ ready: key !== null, seen, empty })) return;
    autoOpened.current = true;
    setOpen(true);
  }, [empty, key, seen]);

  useEffect(() => {
    if (!open || seen !== false) return;
    void getElectronAPI().markTourSeen(COORDINATOR_INTRO_TOUR_ID)
      .then(() => queryClient.invalidateQueries({ queryKey: ONBOARDING_SESSION_KEY }))
      .catch(() => { /* Best effort: the intro shows again on the next visit. */ });
  }, [open, queryClient, seen]);

  return { open, setOpen };
}
