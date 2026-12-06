import { hashKey, type QueryClient } from '@tanstack/react-query';
import type { SkillInfo } from 'cairnly-runtime-bindings/types';
import { mergeInstalledSkills } from './catalog';
import { queryKeys } from '../../../lib/query-keys';

export type SkillCacheOwner = { accountId: string; spaceId: string; generation: number; runtimeUrl: string; workspaceId: string | null };

export function applyInstalledSkillToSpaceCache(client: QueryClient, owner: SkillCacheOwner, installed: SkillInfo): void {
  const scope = hashKey([owner.accountId, owner.spaceId, ['installed-skills', owner.workspaceId]]);
  client.setQueriesData<SkillInfo[]>({
    queryKey: queryKeys.installedSkills(owner.runtimeUrl, owner.workspaceId),
    predicate: query => query.meta?.spaceCache === scope && query.meta.generation === owner.generation,
  }, (current = []) => mergeInstalledSkills(current, installed));
}
