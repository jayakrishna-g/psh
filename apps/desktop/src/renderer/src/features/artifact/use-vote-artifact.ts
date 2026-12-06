/**
 * Like or dislike a public artifact (pressing the vote already cast takes it
 * back). The runtime answers with fresh counts, which replace the ones on
 * screen without reordering the gallery; see `patchArtifactReactions`.
 */

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { voteOnSharedArtifact } from 'cairnly-runtime-bindings/api';
import type { ArtifactVote } from 'cairnly-runtime-bindings/types';

import { notify } from '@/features/notifications/notification-toast';
import { shareArtifactErrorKey } from '@/features/share/share-error';
import { useRuntimeUrl } from '@/providers/host-state-provider';
import { patchArtifactReactions } from './artifact-queries';
import { nextVote } from './artifact-reactions';

export function useVoteOnSharedArtifact(): {
  /** Cast `value` on the share, or clear it when it is already the user's vote. */
  vote: (shareId: string, value: 1 | -1, current: ArtifactVote | undefined) => void;
  /** The share being voted on right now, if any. */
  voting: string | null;
} {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  const runtimeUrl = useRuntimeUrl();
  const mutation = useMutation({
    mutationFn: ({ shareId, value }: { shareId: string; value: ArtifactVote }) =>
      voteOnSharedArtifact(runtimeUrl!, shareId, value),
    onSuccess: (fresh) => patchArtifactReactions(queryClient, runtimeUrl, fresh),
    onError: (error) => {
      const reason = shareArtifactErrorKey(error);
      notify.danger(t('artifact_vote_failed'), {
        description: reason === 'share_artifact_failed' ? undefined : t(reason),
      });
    },
  });
  const { mutate } = mutation;
  const vote = useCallback(
    (shareId: string, value: 1 | -1, current: ArtifactVote | undefined) =>
      mutate({ shareId, value: nextVote(current, value) }),
    [mutate],
  );
  return { vote, voting: mutation.isPending ? (mutation.variables?.shareId ?? null) : null };
}
