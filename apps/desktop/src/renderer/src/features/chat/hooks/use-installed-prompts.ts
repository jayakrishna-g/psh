import { runtimeJson } from 'cairnly-runtime-bindings/api';
import type { SlashPrompt } from '../composer/triggers';
import { useSpaceInventoryQuery } from './use-space-inventory-query';

export function useInstalledPrompts(runtimeUrl: string | null, workspaceId: string | null | undefined) {
  const query = useSpaceInventoryQuery({
    runtimeUrl,
    workspaceId: workspaceId ?? undefined,
    resource: ['installed-prompts', workspaceId ?? null],
    queryKey: ['workspacePrompts', runtimeUrl, workspaceId ?? null],
    read: async url => {
      const prompts = await runtimeJson<SlashPrompt[]>(url, `/api/prompts?workspace_id=${encodeURIComponent(workspaceId!)}`);
      return prompts.map(({ name, description, argument_hint }) => ({ name, description, argument_hint }));
    },
    enabled: Boolean(workspaceId),
  });
  return { ...query, canUsePrompts: query.verified };
}
