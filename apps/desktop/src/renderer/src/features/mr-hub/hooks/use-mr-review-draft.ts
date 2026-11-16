import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { useSpaceMrReviewDraft } from '@/features/spaces/use-space-page-view';
import type { MrReviewDraft } from '@/features/spaces/space-view-state';
import { spaceQueryIdentity } from '@/lib/space-query-cache';
import { useMrActionOwner } from './use-mr-action-owner';
import { mrReviewDiscussionsQueryKey } from './use-mr-review-discussions';
import type { MergeRequestSummary } from '../types';
import { reviewSourceIdentity } from '../lib/mr-chat-identity';

/** Draft lifetime is independent of a mounted editor or a Runtime connection. */
export function useMrReviewDraft({ mr, target, readOnly, send, onPosted }: {
  mr: Pick<MergeRequestSummary, 'project_id' | 'iid' | 'web_url'>;
  target: readonly ['reply' | 'inline', string];
  readOnly: boolean;
  send: (runtimeUrl: string, draft: MrReviewDraft) => Promise<unknown>;
  onPosted?: () => void;
}) {
  const { activeSpace } = useActiveSpace();
  const accountId = useUser()?.id;
  const queryClient = useQueryClient();
  const { project_id: projectId, iid } = mr;
  // Numeric IDs are only unique within an instance. Keep authored text with its
  // actual review, not the current credential or a possibly recycled Runtime URL.
  // Exclude credentials, query parameters and fragments from retained identity.
  // A missing source cannot authorize or borrow a retained draft.
  const source = reviewSourceIdentity(mr.web_url);
  const sourceError = source ? null : 'Review source unavailable. Reload this review before commenting.';
  const draftKey = source ? JSON.stringify([source, projectId, iid, ...target]) : null;
  const [draft, update, clear] = useSpaceMrReviewDraft(activeSpace, draftKey);
  const actions = useMrActionOwner(['review-draft', draftKey]);
  // Mutations stay in React Query, not in the draft store. Include no connection
  // generation: returning/reconnecting cannot duplicate a still-pending send.
  const mutationKey = ['mr-review-post', accountId, activeSpace.id, draftKey];
  const pending = useIsMutating({ mutationKey, exact: true }) > 0;
  const post = useMutation({
    mutationKey,
    retry: false,
    mutationFn: async (submitted: MrReviewDraft) => {
      if (sourceError) throw new Error(sourceError);
      if (readOnly || !submitted.body.trim()) throw new Error('Verify this Space before posting a comment.');
      const lease = actions.capture();
      if (queryClient.isMutating({ mutationKey, exact: true }) > 1) throw new Error('This comment is already being posted.');
      await send(lease.owner.runtimeUrl, submitted);
      // An off-page success can mark its original discussions stale, but these
      // numeric IDs may now belong to a replacement GitLab instance. Never
      // invalidate that identity or start a read through a retired connection.
      if (lease.isCredentialCurrent()) {
        const discussions = spaceQueryIdentity({
          scope: { accountId: lease.owner.accountId, spaceId: activeSpace.id, resource: ['mr-hub', 'discussions', projectId, iid] },
          generation: lease.owner.generation,
          queryKey: mrReviewDiscussionsQueryKey(lease.owner.runtimeUrl, { project_id: projectId, iid }),
        });
        void queryClient.invalidateQueries({ queryKey: discussions.queryKey, exact: true, refetchType: 'none' });
      }
      // A confirmed send can retire only its exact submitted draft, even after
      // navigating away. The captured store cannot touch a new account session.
      // Uncertain failures retain the text; newer edits always win.
      const cleared = clear(submitted);
      if (lease.isCurrent()) onPosted?.();
      return { cleared, isCurrent: lease.isCurrent };
    },
  });
  return { draft, update, clear, post, pending, sourceError, canPost: !sourceError && !readOnly && actions.enabled };
}
