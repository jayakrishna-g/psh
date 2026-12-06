/**
 * The real MCP servers the local agent runs, grouped by scope — sourced from
 * the config endpoints the runtime pools actually read (`/api/mcp/config/global`
 * for `~/.cairnly/mcp.json`, `/api/mcp/config?workspace_root=…` for the workspace's
 * `.cairnly/mcp.json`) plus the runtime-managed defaults. This replaces the
 * composer's old dependency on the marketplace catalog / `/api/store/composer/resolve`,
 * whose non-runtime toggles the local runtime ignores.
 *
 * Scope model mirrors `features/marketplace/lib/catalog.ts` (`installedMcpItems`):
 * `runtime | global | workspace`. Workspace config shadows a same-named global
 * server (workspace wins), matching `Workspace.shadowed_global_aliases()`.
 */
import { useMemo } from 'react';
import { isRuntimeError } from 'cairnly-runtime-bindings/api';

import { queryKeys } from '@/lib/query-keys';
import type { CatalogMcpServer } from '@/features/marketplace/hooks/use-catalog';
import { fetchInstalledMcpSummary } from '@/features/marketplace/lib/installed-mcp-summary';
import { useSpaceInventoryQuery } from './use-space-inventory-query';

export type McpServerScope = 'runtime' | 'global' | 'workspace';

/** An mcp.json the runtime could not parse (syntax error) — surfaced so the UI
 *  can tell the user which config file to fix. The config endpoints answer 500
 *  ("Failed to read mcp.json: …") when the file isn't valid JSON. */
export type McpConfigError = { scope: 'global' | 'workspace'; message: string };

export type ScopedMcpServer = {
  /** Toggle key written into `disabled_mcp_server_ids`: server_id for runtime
   *  servers, config alias for global/workspace. */
  key: string;
  scope: McpServerScope;
  displayName: string;
  description?: string;
  /** A global server whose alias the workspace also configures — the workspace
   *  one wins, so this global entry is not actually offered to the agent. */
  shadowed?: boolean;
};

function isRuntimeManaged(server: CatalogMcpServer): boolean {
  return (
    server.runtime_managed === true ||
    server.enabled_by_default === true ||
    server.source === 'runtime'
  );
}

export function useScopedMcpServers(
  runtimeUrl: string | null,
  workspaceRoot: string | null | undefined,
  workspaceId?: string,
) {
  const globalQuery = useSpaceInventoryQuery({
    runtimeUrl, workspaceId,
    resource: ['installed-mcp', 'global'],
    queryKey: [...queryKeys.mcpConfigGlobal(runtimeUrl), 'composer-summary'],
    read: url => fetchInstalledMcpSummary(url, '/api/mcp/config/global'),
  });

  const workspaceQuery = useSpaceInventoryQuery({
    runtimeUrl, workspaceId,
    resource: ['installed-mcp', 'workspace', workspaceId ?? null, workspaceRoot ?? null],
    queryKey: [...queryKeys.mcpConfig(runtimeUrl, workspaceRoot ?? null), 'composer-summary'],
    read: url =>
      fetchInstalledMcpSummary(
        url,
        `/api/mcp/config?workspace_root=${encodeURIComponent(workspaceRoot!)}`,
      ),
    enabled: Boolean(workspaceRoot),
  });

  const globalAliases = globalQuery.presentationData?.aliases ?? [];
  const workspaceAliases = workspaceQuery.presentationData?.aliases ?? [];
  const workspaceAliasSet = new Set(workspaceAliases);

  const runtimeServers: ScopedMcpServer[] = [];
  const seenRuntime = new Set<string>();
  for (const server of [
    ...(globalQuery.presentationData?.runtimeServers ?? []),
    ...(workspaceQuery.presentationData?.runtimeServers ?? []),
  ]) {
    const key = server.server_id || server.id;
    if (!key || seenRuntime.has(key) || !isRuntimeManaged(server)) continue;
    seenRuntime.add(key);
    runtimeServers.push({
      key,
      scope: 'runtime',
      displayName: server.display_name || server.name || key,
      description: server.description ?? undefined,
    });
  }

  const globalServers: ScopedMcpServer[] = globalAliases.map((alias) => ({
    key: alias,
    scope: 'global',
    displayName: alias,
    // Workspace config wins a same-named alias — mark the global one shadowed
    // so the dialog can grey/hide it instead of implying two live servers.
    shadowed: workspaceAliasSet.has(alias),
  }));

  const workspaceServers: ScopedMcpServer[] = workspaceAliases.map((alias) => ({
    key: alias,
    scope: 'workspace',
    displayName: alias,
  }));

  // The config-read failure surfaces as a 500 whose message is
  // "Failed to read mcp.json: …" (see the runtime's `_read_config_path`). Match
  // that message specifically — the same endpoint can also 500 for unrelated
  // reasons (e.g. resolving the authenticated user for runtime-default
  // metadata), and those must NOT be reported as an invalid config file.
  // Memoised so the toast effect only fires when the error appears/clears.
  const configError = useMemo<McpConfigError | null>(() => {
    const asConfigError = (
      err: unknown,
      scope: 'global' | 'workspace',
    ): McpConfigError | null =>
      isRuntimeError(err) && err.status === 500 && err.message.includes('mcp.json')
        ? { scope, message: err.message }
        : null;
    return (
      (globalQuery.connected ? asConfigError(globalQuery.error, 'global') : null) ??
      (workspaceQuery.connected && workspaceRoot ? asConfigError(workspaceQuery.error, 'workspace') : null)
    );
  }, [globalQuery.connected, globalQuery.error, workspaceQuery.connected, workspaceQuery.error, workspaceRoot]);

  const canUseServers = globalQuery.verified && (!workspaceRoot || workspaceQuery.verified);
  const servers = [...runtimeServers, ...globalServers, ...workspaceServers];

  return {
    servers,
    verifiedServers: canUseServers ? servers : [],
    canUseServers,
    canUse: () => globalQuery.canUse() && (!workspaceRoot || workspaceQuery.canUse()),
    connected: globalQuery.connected,
    space: globalQuery.space,
    canRefresh: globalQuery.canRefresh && (!workspaceRoot || workspaceQuery.canRefresh),
    isRefreshing: globalQuery.isFetching || workspaceQuery.isFetching,
    refresh: async () => { await Promise.all([globalQuery.refresh(), workspaceQuery.refresh()]); },
    isLoading: globalQuery.isLoading || workspaceQuery.isLoading,
    error: globalQuery.error ?? (workspaceRoot ? workspaceQuery.error : null),
    configError,
  };
}

export type UseScopedMcpServersResult = ReturnType<typeof useScopedMcpServers>;
