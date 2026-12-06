/**
 * React Query hook for the agent's currently-installed skills.
 *
 * Powers the chat composer's `/` slash picker. Backed by
 * `GET /api/skills?workspace_id=…`, which returns whatever skills the
 * runtime's `CapabilityRegistry` has discovered for the active workspace
 * (workspace dirs override global; see `capabilities.py`).
 *
 * Callers that install or remove skills should invalidate
 * `queryKeys.installedSkills(...)` so the picker reflects the change
 * without waiting for `staleTime` to elapse.
 */

import type { SkillInfo } from 'cairnly-runtime-bindings/types';
import { runtimeJson } from 'cairnly-runtime-bindings/api';

import { queryKeys } from '@/lib/query-keys';
import { useSpaceInventoryQuery } from './use-space-inventory-query';

export function useInstalledSkills(
  runtimeUrl: string | null,
  workspaceId: string | null | undefined,
) {
  const query = useSpaceInventoryQuery({
    runtimeUrl,
    workspaceId: workspaceId ?? undefined,
    resource: ['installed-skills', workspaceId ?? null],
    queryKey: queryKeys.installedSkills(runtimeUrl, workspaceId ?? null),
    read: async url => {
      const path = workspaceId
        ? `/api/skills?workspace_id=${encodeURIComponent(workspaceId)}`
        : '/api/skills';
      const skills = await runtimeJson<SkillInfo[]>(url, path);
      return skills.map(({ name, description, scope, source_path }) => ({ name, description, scope, source_path }));
    },
  });
  return { ...query, canUseSkills: query.verified };
}
