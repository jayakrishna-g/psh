import { skipToken, useQuery } from '@tanstack/react-query';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { spaceIntegrationRevisionKey } from './space-integration-cache';

/** Non-secret, session-only lifetime for credential-dependent local UI state. */
export function useSpaceIntegrationRevision(service: 'gitlab' | 'harness') {
  const { activeSpace } = useActiveSpace();
  const accountId = useUser()?.id ?? '';
  return useQuery({
    queryKey: spaceIntegrationRevisionKey({ accountId, spaceId: activeSpace.id, service }),
    queryFn: skipToken, enabled: false, gcTime: Infinity, initialData: 0,
  }).data;
}
