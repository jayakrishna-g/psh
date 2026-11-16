import { useCallback, useContext } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { SpaceSummary, SpacesSnapshot } from '@shared/space-types';
import { queryKeys } from '@/lib/query-keys';
import { InternalWorkspaceRuntimeContext } from '@/lib/internal-workspace-runtime-context';
import { getHostStateSnapshot, useUser } from '@/providers/host-state-provider';
import { useActiveSpace } from '@/providers/space-provider';

/** Retained chats and auxiliary windows query their machine, not the active Space. */
export function useSpaceQueryTarget(runtimeUrlOverride?: string | null, workspaceId?: string) {
  const queryClient = useQueryClient();
  const accountId = useUser()?.id ?? null;
  const { activeSpace, spaces, isReady } = useActiveSpace();
  const internal = useContext(InternalWorkspaceRuntimeContext);
  const ownsInternalWorkspace = useCallback((candidate: SpaceSummary) => Boolean(internal
    && internal.workspaceId === workspaceId && internal.accountId === accountId
    && internal.spaceId === candidate.id && internal.runtimeUrl === candidate.runtimeUrl
    && internal.generation === candidate.generation && internal.isCurrent()), [accountId, internal, workspaceId]);
  const space = workspaceId !== undefined
    ? spaces.find(candidate => candidate.workspaceIds.includes(workspaceId) || ownsInternalWorkspace(candidate))
    : runtimeUrlOverride
      ? spaces.find(candidate => candidate.runtimeUrl === runtimeUrlOverride)
      : activeSpace;
  const runtimeUrl = runtimeUrlOverride === undefined ? space?.runtimeUrl ?? null : runtimeUrlOverride;
  const connected = Boolean(isReady && accountId && space?.connected && runtimeUrl && space.runtimeUrl === runtimeUrl);
  const spaceId = space?.id;
  const generation = space?.generation;

  // Read authoritative state between asynchronous dispatches. React may not yet
  // have committed a pushed replacement, and another pane may still observe the
  // old query. Switching the active Space alone does not retire this machine.
  const isCurrent = useCallback(() => {
    if (!connected || !spaceId) return false;
    const host = getHostStateSnapshot();
    const live = queryClient.getQueryData<SpacesSnapshot>(queryKeys.accountSpaces(accountId))?.spaces.find(candidate => candidate.id === spaceId);
    return host.user?.id === accountId && Boolean(live?.connected
      && live.runtimeUrl === runtimeUrl && live.generation === generation
      && (workspaceId === undefined || live.workspaceIds.includes(workspaceId) || ownsInternalWorkspace(live))
      && (live.kind !== 'local' || (host.runtimeStatus === 'ready' && !host.runtimeError && host.runtimeUrl === runtimeUrl)));
  }, [accountId, connected, generation, ownsInternalWorkspace, queryClient, runtimeUrl, spaceId, workspaceId]);
  const assertCurrent = useCallback((signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!isCurrent()) throw new Error('This Space query was superseded.');
  }, [isCurrent]);
  return { queryClient, accountId, space, runtimeUrl, connected, isCurrent, assertCurrent };
}
