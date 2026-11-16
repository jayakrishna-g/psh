import { runtimeJson } from './api.js';

export type RuntimeInstallDestination = 'workspace' | 'global';

export type RuntimeInstallSkillRequest = {
  /** Reviewed skills: installed at their approved revision, verified byte for byte. */
  skill_id?: string;
  source?: string;
  item_id?: string;
  display_name: string;
  target: RuntimeInstallDestination;
  workspace_id?: string | null;
  workspace_root?: string | null;
};

export type RuntimeMcpServerEntry = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
};

export type RuntimeInstallMcpServerRequest = {
  destination: RuntimeInstallDestination;
  workspace_root?: string | null;
  alias: string;
  entry: RuntimeMcpServerEntry;
};

export async function installRuntimeSkill(
  runtimeUrl: string,
  request: RuntimeInstallSkillRequest,
): Promise<unknown> {
  return runtimeJson(runtimeUrl, '/api/skills/install', {
    method: 'POST',
    body: {
      ...(request.skill_id ? { skill_id: request.skill_id } : { source: request.source, item_id: request.item_id }),
      display_name: request.display_name,
      target: request.target,
      ...(request.target === 'workspace'
        ? {
            workspace_id: request.workspace_id,
            workspace_root: request.workspace_root,
          }
        : {}),
    },
  });
}

export async function installRuntimeMcpServer(
  runtimeUrl: string,
  request: RuntimeInstallMcpServerRequest,
): Promise<unknown> {
  if (request.destination === 'workspace' && !request.workspace_root) {
    throw new Error('No active workspace is available.');
  }

  const path = request.destination === 'global'
    ? '/api/mcp/config/global/servers'
    : `/api/mcp/config/servers?workspace_root=${encodeURIComponent(request.workspace_root!)}`;
  return runtimeJson(runtimeUrl, path, {
    method: 'POST',
    body: {
      alias: request.alias,
      entry: request.entry,
    },
  });
}

export async function refreshRuntimeStore(runtimeUrl: string): Promise<unknown> {
  return runtimeJson(runtimeUrl, '/api/store/refresh', { method: 'POST' });
}
