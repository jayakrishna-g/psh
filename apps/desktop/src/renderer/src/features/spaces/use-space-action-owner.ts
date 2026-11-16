import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { hashKey, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useActiveSpace } from '@/providers/space-provider';
import { getHostStateSnapshot, useUser } from '@/providers/host-state-provider';
import { queryKeys } from '@/lib/query-keys';
import type { SpaceRuntimeOwner, SpacesSnapshot } from '@shared/space-types';
import { useOptionalSpaceNavigation } from './SpaceNavigationProvider';

/** Capture the machine that authorized an action, not the machine at completion. */
export function useSpaceActionOwner(resource: QueryKey, ready = true) {
  const { activeSpace: space, isReady } = useActiveSpace();
  const accountId = useUser()?.id;
  const navigation = useOptionalSpaceNavigation();
  const captureSelection = navigation?.captureSelection;
  const queryClient = useQueryClient();
  const enabled = Boolean(navigation && accountId && isReady && ready && space.connected && space.runtimeUrl);
  const key = hashKey([accountId, space.id, space.generation, space.runtimeUrl, resource]);
  const target = useMemo(() => ({ active: false }), [key, enabled]);
  const current = useRef(target);
  current.current = target;
  useLayoutEffect(() => {
    target.active = true;
    return () => { target.active = false; };
  }, [target]);

  const tryCapture = useCallback(() => {
    if (!captureSelection) return null;
    const selectionIsCurrent = captureSelection();
    const isCurrent = () => {
      if (!enabled || !target.active || current.current !== target || !selectionIsCurrent()
        || getHostStateSnapshot().user?.id !== accountId) return false;
      // A pushed replacement revokes capability before React commits its render.
      const snapshot = queryClient.getQueryData<SpacesSnapshot>(queryKeys.accountSpaces(accountId));
      const live = snapshot?.spaces.find(candidate => candidate.id === space.id);
      return Boolean(snapshot?.activeSpaceId === space.id && live?.connected
        && live.generation === space.generation && live.runtimeUrl === space.runtimeUrl);
    };
    if (!isCurrent() || !accountId || !space.runtimeUrl) return null;
    const owner: SpaceRuntimeOwner = { accountId, runtimeUrl: space.runtimeUrl, generation: space.generation };
    return { owner, isCurrent };
  }, [accountId, captureSelection, enabled, queryClient, space.id, space.generation, space.runtimeUrl, target]);
  const capture = useCallback(() => {
    const lease = tryCapture();
    if (!lease) throw new Error('This Space action was superseded. Refresh this Space and try again.');
    return lease;
  }, [tryCapture]);
  return { capture, tryCapture, enabled, key };
}
