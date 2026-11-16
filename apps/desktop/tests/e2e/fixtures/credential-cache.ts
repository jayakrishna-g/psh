import type { QueryClient } from '@tanstack/react-query';
import { spaceCachedQueryOptions } from '../../../src/renderer/src/lib/space-query-cache';
import { resetSpaceIntegrationCache } from '../../../src/renderer/src/lib/space-integration-cache';

/** Real cache entries; only the remote responses are synthetic. */
export function credentialCacheFixture(client: QueryClient, owner: () => { accountId: string; spaceId: string; generation: number }) {
  return {
    retireIntegration: (service: 'gitlab' | 'harness') => resetSpaceIntegrationCache(client, { ...owner(), service }),
    seedCredentialViews: async (service: 'gitlab' | 'harness') => {
      const current = owner();
      const resource = service === 'gitlab' ? ['mr-hub', 'list', 'mine'] : ['harness', 'deploys', true, 'mine'];
      const cases = [
        { ...current, resource, marker: 'old-credential' },
        { ...current, generation: current.generation - 1, resource, marker: 'old-credential' },
        { ...current, resource: service === 'gitlab' ? ['gitlab-projects', 'https://fixture.test'] : ['mr-hub', 'job-log', 1, 2, 'harness:3'], marker: 'old-credential' },
        { ...current, resource, spaceId: 'another-space', marker: 'other-space' },
        { ...current, resource, accountId: 'another-account', marker: 'other-account' },
        { ...current, resource: ['scheduled-tasks', 'list'], marker: 'other-service' },
        { ...current, resource: ['git-repositories'], marker: 'machine-repositories' },
      ];
      await Promise.all(cases.map(({ marker, ...scope }) => client.fetchQuery({
        ...spaceCachedQueryOptions({ queryClient: client, scope, generation: scope.generation,
          queryKey: ['credential-fixture', service, scope.resource, scope.accountId, scope.spaceId],
          enabled: true, queryFn: async () => ({ credentialFixture: service, marker }),
        }), staleTime: 0,
      })));
    },
    credentialViews: (service: string) => client.getQueryCache().getAll()
      .map(query => query.state.data as { credentialFixture?: string; marker?: string } | undefined)
      .filter(data => data?.credentialFixture === service).map(data => data!.marker).sort(),
  };
}
