import { useQuery } from '@tanstack/react-query';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { queryKeys } from '@/lib/query-keys';
import type { InstalledRevisions } from '@/features/marketplace/lib/store';

/** Which Marketplace skill and revision own each installed folder (skills.lock.json). */
export function useInstalledRevisions(runtimeUrl: string | null, workspaceRoot: string | null) {
  return useQuery<InstalledRevisions>({
    queryKey: queryKeys.installedSkillRevisions(runtimeUrl, workspaceRoot),
    enabled: Boolean(runtimeUrl),
    queryFn: () =>
      runtimeJson<InstalledRevisions>(
        runtimeUrl!,
        `/api/skills/installed-revisions${workspaceRoot ? `?workspace_root=${encodeURIComponent(workspaceRoot)}` : ''}`,
      ),
  });
}
