import type {
  ChatSummary,
  LocalToolSummary,
  ResolveComposerPayload,
  StoreMcpServer,
} from '../core/types.js';
export {
  isRuntimeManagedMcpServer,
  isMcpServerEnabledByPreferences,
  toggleMcpServerPreference,
} from './composer-preferences.js';

export type ToolInventory = {
  builtInToolServers: Array<{ server_id: string; display_name?: string | null }>;
  builtInToolOptions: StoreMcpServer[];
  extraToolOptions: StoreMcpServer[];
  selectedExtraToolServers: Array<{ server_id: string; display_name?: string | null; server_type?: string | null }>;
  workspaceLocalTools: LocalToolSummary[];
};

export function buildToolInventory(
  chat: ChatSummary | null,
  // Unused since the agent catalog was removed: "built-in" tools were the
  // servers bound to the selected agent, and nothing binds servers now. Kept in
  // the signature so callers are unchanged; the builtIn* fields stay empty.
  _resolved: ResolveComposerPayload | null,
  mcpServers: StoreMcpServer[],
): ToolInventory {
  const metadataById = new Map(mcpServers.map((server) => [server.server_id, server]));

  // Composer-disabled servers stay listed: this list is where their toggle
  // lives, so filtering them out would leave no way to turn them back on.
  const extraToolOptions = mcpServers
    .filter((server) => server.server_type !== 'artifact')
    .map((server) => ({
      ...server,
      display_name: server.display_name ?? server.server_id,
      server_type: server.server_type ?? null,
    }));

  const selectedExtraToolServers = (chat?.composer_preferences.extra_tool_server_ids ?? []).map((serverId) => {
    const metadata = metadataById.get(serverId);
    return {
      server_id: serverId,
      display_name: metadata?.display_name,
      server_type: metadata?.server_type,
    };
  });

  return {
    builtInToolServers: [],
    builtInToolOptions: [],
    extraToolOptions,
    selectedExtraToolServers,
    workspaceLocalTools: chat?.local_tools ?? [],
  };
}
