import type { QueryClient } from '@tanstack/react-query';
import type { SpaceRuntimeOwner } from '../../../../../shared/space-types';
import { spaceQueryIdentity } from '../../../lib/space-query-cache';
import type { MrPipelineStatus } from '../api';
import type { MergeRequestSummary } from '../types';
import { buildStages, pipelineFailureDigest } from './pipeline-stages';

export function mrPipelineQueryIdentity(projectId: number, iid: number, runtimeUrl: string | null) {
  return {
    resource: ['pipeline-status', projectId, iid],
    queryKey: ['mr-hub', 'pipeline-status', projectId, iid, runtimeUrl],
  };
}

/**
 * Derive launch context from a recent verified read, with no separate digest store.
 * Saved presentation from another connection can stay visible, but it cannot
 * become agent context. The caller must still own the connected launch lease.
 */
export function getPipelineDigest(
  queryClient: QueryClient,
  owner: SpaceRuntimeOwner & { spaceId: string },
  mr: Pick<MergeRequestSummary, 'project_id' | 'iid' | 'sha'>,
): string | null {
  const identity = mrPipelineQueryIdentity(mr.project_id, mr.iid, owner.runtimeUrl);
  const { queryKey } = spaceQueryIdentity({
    scope: { accountId: owner.accountId, spaceId: owner.spaceId, resource: ['mr-hub', ...identity.resource] },
    queryKey: identity.queryKey, generation: owner.generation,
  });
  const state = queryClient.getQueryState<MrPipelineStatus>(queryKey);
  // The Build tab polls every 20s. Older/error/refreshing data is useful to
  // display, but let the agent fetch current logs instead of asserting it is fresh.
  if (!state || state.status !== 'success' || state.fetchStatus !== 'idle'
    || state.isInvalidated || state.dataUpdatedAt < Date.now() - 30_000) return null;
  const latest = state.data?.latest;
  if (!latest || (mr.sha && latest.sha !== mr.sha)) return null;
  return pipelineFailureDigest(buildStages(latest));
}
