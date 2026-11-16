import { useCallback, useContext } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { getSpaceIntegrationRevision } from '@/lib/space-integration-cache';
import { useSpaceIntegrationRevision } from '@/lib/use-space-integration-revision';
import { MrReadAccess } from './use-mr-space-query';

/** A mounted MR action may finish only for the selection that authorized it. */
export function useMrActionOwner(resource: QueryKey) {
  const parentReady = useContext(MrReadAccess);
  const { activeSpace } = useActiveSpace();
  const accountId = useUser()?.id;
  const queryClient = useQueryClient();
  const revision = useSpaceIntegrationRevision('gitlab') ?? 0;
  const action = useSpaceActionOwner([...resource, 'gitlab', revision], parentReady);
  // Compare against the identity that rendered the control, not a fresh revision
  // at click time: credential retirement can precede React's next render.
  const isCredentialCurrent = useCallback(() => {
    if (!accountId) return false;
    return getSpaceIntegrationRevision(queryClient, {
      accountId, spaceId: activeSpace.id, service: 'gitlab',
    }) === revision;
  }, [accountId, activeSpace.id, queryClient, revision]);
  const tryCaptureAction = action.tryCapture;
  const tryCapture = useCallback(() => {
    if (!isCredentialCurrent()) return null;
    const lease = tryCaptureAction();
    if (!lease) return null;
    return { ...lease, isCredentialCurrent, isCurrent: () => lease.isCurrent() && isCredentialCurrent() };
  }, [tryCaptureAction, isCredentialCurrent]);
  const capture = useCallback(() => {
    const lease = tryCapture();
    if (!lease) throw new Error('This review action was superseded. Reload this review and try again.');
    return lease;
  }, [tryCapture]);
  return { capture, tryCapture, enabled: action.enabled && isCredentialCurrent(), key: action.key };
}
