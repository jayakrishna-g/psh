import { runtimeJson } from 'cairnly-runtime-bindings/api';
import type { CatalogMcpServer } from '../hooks/use-catalog';

/** Project display metadata before caching: mcp.json may contain env/header credentials. */
export async function fetchInstalledMcpSummary(runtimeUrl: string, path: string) {
  const config = await runtimeJson<{
    mcp_servers?: Record<string, unknown>;
    runtime_mcp_servers?: CatalogMcpServer[];
  }>(runtimeUrl, path);
  return {
    aliases: Object.keys(config.mcp_servers ?? {}),
    runtimeServers: (config.runtime_mcp_servers ?? []).map(server => ({
      id: server.id,
      server_id: server.server_id,
      name: server.name,
      display_name: server.display_name,
      description: server.description,
      source: server.source,
      runtime_managed: server.runtime_managed,
      enabled_by_default: server.enabled_by_default,
    })),
  };
}
