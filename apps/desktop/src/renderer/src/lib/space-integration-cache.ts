import { hashKey, notifyManager, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query';

type IntegrationOwner = { accountId: string; spaceId: string; service: 'gitlab' | 'harness' };
type AcknowledgedStatus = { queryKey: QueryKey; data: unknown };

export function spaceIntegrationRevisionKey(owner: IntegrationOwner) {
  return ['space-integration-revision', owner.accountId, owner.spaceId, owner.service] as const;
}

export function getSpaceIntegrationRevision(client: QueryClient, owner: IntegrationOwner) {
  return client.getQueryData<number>(spaceIntegrationRevisionKey(owner)) ?? 0;
}

function belongsToIntegration(query: Query, owner: IntegrationOwner) {
  if (typeof query.meta?.spaceCache !== 'string') return false;
  let scope: unknown;
  try { scope = JSON.parse(query.meta.spaceCache); } catch { return false; }
  if (!Array.isArray(scope)) return false;
  const [accountId, spaceId, resource] = scope;
  if (accountId !== owner.accountId || spaceId !== owner.spaceId || !Array.isArray(resource)) return false;
  if (owner.service === 'harness') {
    // Pipeline status includes eagerly fetched Harness traces as well as jobs.
    return resource[0] === 'harness'
      || (resource[0] === 'mr-hub' && ['pipeline-status', 'job-log'].includes(resource[1]));
  }
  return resource[0] === 'gitlab-status' || resource[0] === 'gitlab-projects'
    || (resource[0] === 'mr-hub' && !['checkout-workspace', 'existing-chat'].includes(resource[1]));
}

/**
 * A credential/instance change is an identity boundary, not a stale-data refresh.
 * Retire every generation synchronously, including reads whose transport ignores
 * cancellation. Keep mounted observers so they render loading/error, not orphaned
 * old data; unobserved queries can be removed outright. Independent services and
 * machine-local project/chat discovery retain their cache.
 *
 * Only a still-current action may supply its acknowledged status. A late action
 * clears its owning cache but never publishes status into a replacement Runtime.
 */
export function resetSpaceIntegrationCache(client: QueryClient, owner: IntegrationOwner, status?: AcknowledgedStatus): Promise<void> {
  return notifyManager.batch(() => {
    const revisionKey = spaceIntegrationRevisionKey(owner);
    // This session-only lifetime marker must outlive data GC; otherwise an old
    // revision could become current again. QueryClient.clear() on logout owns it.
    client.getQueryCache().build(client, { queryKey: revisionKey, gcTime: Infinity });
    client.setQueryData(revisionKey, getSpaceIntegrationRevision(client, owner) + 1);
    const queries = new Set(client.getQueryCache().findAll({ predicate: query => belongsToIntegration(query, owner) }));
    const statusHash = status ? hashKey(status.queryKey) : null;
    for (const query of queries) {
      if (query.getObserversCount() === 0 && query.queryHash !== statusHash) {
        client.removeQueries({ queryKey: query.queryKey, exact: true });
      } else {
        query.reset();
      }
    }
    if (status) client.setQueryData(status.queryKey, status.data);
    return client.refetchQueries({ type: 'active', predicate: query => queries.has(query) && query.queryHash !== statusHash });
  });
}
