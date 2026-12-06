import { runtimeJson } from 'cairnly-runtime-bindings/api';
import type { ExplorationWorkspaceCategory } from '../../../shared/workspace-types.js';

export type ApplyWorkspaceTemplateResult = {
  ok: boolean;
  files: string[];
};

type RuntimeJson = (
  runtimeUrl: string,
  path: string,
  options?: { method?: string; body?: unknown },
) => Promise<unknown>;

export async function writeExplorationWorkspaceTemplate(
  workspaceRoot: string,
  category: ExplorationWorkspaceCategory,
  {
    runtimeUrl,
    applyTemplate = runtimeJson,
  }: {
    runtimeUrl: string;
    applyTemplate?: RuntimeJson;
  },
): Promise<ApplyWorkspaceTemplateResult> {
  return await applyTemplate(
    runtimeUrl,
    '/api/workspace-templates/exploration/apply',
    {
      method: 'POST',
      body: {
        category,
        workspace_root: workspaceRoot,
      },
    },
  ) as ApplyWorkspaceTemplateResult;
}
