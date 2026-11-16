import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { spaceQueryIdentity } from '../src/renderer/src/lib/space-query-cache.ts';
import { applyInstalledSkillToSpaceCache } from '../src/renderer/src/features/marketplace/lib/installed-skill-cache.ts';

test('acknowledged installation updates only the current account, machine, generation and project inventory', () => {
  const client = new QueryClient();
  const seed = (accountId = 'alice', spaceId = 'build', generation = 3, workspaceId: string | null = 'project') => {
    const identity = spaceQueryIdentity({ scope: { accountId, spaceId, resource: ['installed-skills', workspaceId] }, generation,
      queryKey: ['installed-skills', 'http://runtime.test', workspaceId] });
    client.getQueryCache().build(client, identity);
    client.setQueryData(identity.queryKey, []);
    return identity.queryKey;
  };
  const current = seed();
  const others = [seed('bob'), seed('alice', 'other-machine'), seed('alice', 'build', 2), seed('alice', 'build', 3, 'other-project')];
  const installed = { name: 'new-skill', description: 'Installed', scope: 'workspace', source_path: '/skills/new' } as any;
  applyInstalledSkillToSpaceCache(client, { accountId: 'alice', spaceId: 'build', generation: 3, runtimeUrl: 'http://runtime.test', workspaceId: 'project' }, installed);
  assert.deepEqual(client.getQueryData(current), [installed]);
  for (const key of others) assert.deepEqual(client.getQueryData(key), []);
  assert.equal(client.getQueryData(['installed-skills', 'http://runtime.test', 'project']), undefined, 'No unscoped authoritative-looking inventory is created');
  client.clear();
});
