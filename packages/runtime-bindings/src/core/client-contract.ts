/**
 * Cross-client runtime feature contract.
 *
 * "Parity" here means every client can drive the same local-runtime features.
 * Host affordances such as Desktop git panels, SSH workspace management,
 * hand-off between Spaces, Electron terminals, and native update UI
 * intentionally stay outside this contract.
 */

export type RuntimeClientId = 'desktop' | 'cli' | 'vscode';

export type RuntimeFeatureId =
  | 'runtime.lifecycle'
  | 'runtime.auth'
  | 'workspace.register'
  | 'chat.history'
  | 'chat.streaming'
  | 'chat.branching'
  | 'chat.todos'
  | 'chat.plans'
  | 'chat.delegated_tasks'
  | 'chat.approvals'
  | 'composer.preferences'
  | 'store.models'
  | 'store.llms'
  | 'store.mcp_servers'
  | 'skills.installed'
  | 'marketplace.catalog'
  | 'mcp.config'
  | 'mcp.apps'
  | 'memory.workspace';

export type HostOnlyFeatureId =
  | 'desktop.git'
  | 'desktop.ssh'
  | 'desktop.handoff'
  | 'desktop.native_workspace_switching'
  | 'desktop.terminal'
  | 'desktop.updater';

export type RuntimeFeatureContract = {
  id: RuntimeFeatureId;
  label: string;
  runtimeRoutes: string[];
  clients: Record<RuntimeClientId, boolean>;
};

export const runtimeFeatureContracts: RuntimeFeatureContract[] = [
  {
    id: 'runtime.lifecycle',
    label: 'Runtime lifecycle, health, readiness, restart',
    runtimeRoutes: ['/health', '/ready', '/api/runtime/shutdown'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'runtime.auth',
    label: 'Runtime auth login, logout, current user, scoped auth finalization',
    runtimeRoutes: ['/api/auth/login-url', '/api/auth/whoami', '/api/auth/logout', '/api/auth/finalize-scope'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'workspace.register',
    label: 'Register and resolve a runtime workspace for the active client context',
    runtimeRoutes: ['/api/workspaces', '/api/workspaces/{workspace_id}'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'chat.history',
    label: 'Create, restore, list, pin, rename, archive, and load chats',
    runtimeRoutes: ['/api/workspaces/{workspace_id}/chats'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'chat.streaming',
    label: 'Socket streaming with resumable turns, tool events, usage, and elicitation',
    runtimeRoutes: ['socket.io:/chat'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'chat.branching',
    label: 'Message variants, retry/edit/fork flows, and variant selection',
    runtimeRoutes: [
      '/api/workspaces/{workspace_id}/chats/{chat_id}/messages/{message_id}/variants',
      '/api/workspaces/{workspace_id}/chats/{chat_id}/fork',
    ],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'chat.todos',
    label: 'Runtime todo capability state for a chat',
    runtimeRoutes: ['/api/workspaces/{workspace_id}/chats/{chat_id}/todos'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'chat.plans',
    label: 'Runtime plan capability list, detail, accept, and feedback actions',
    runtimeRoutes: ['/api/workspaces/{workspace_id}/chats/{chat_id}/plans'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'chat.delegated_tasks',
    label: 'Delegated task stream events and task-tool previews',
    runtimeRoutes: ['socket.io:sub_agent_event'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'chat.approvals',
    label: 'Runtime tool approval, ask-user-question, and client response round-trips',
    runtimeRoutes: ['socket.io:approval_request', 'socket.io:approval_response'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'composer.preferences',
    label: 'Mode, LLM, and MCP tool-server composer preferences',
    runtimeRoutes: ['/api/store/composer/resolve'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'store.models',
    label: 'Runtime model registry',
    runtimeRoutes: ['/api/models'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'store.llms',
    label: 'Store-backed LLM registry',
    runtimeRoutes: ['/llm/v1/models'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'store.mcp_servers',
    label: 'Runtime/store MCP server registry',
    runtimeRoutes: ['/api/store/mcp-servers'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'skills.installed',
    label: 'Installed skills discovered by the runtime capability registry and skill installs',
    runtimeRoutes: ['/api/skills', '/api/skills/install'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'marketplace.catalog',
    label: 'Unified skill, plugin, and MCP catalog reads',
    runtimeRoutes: [
      '/api/store/skills/catalog',
      '/api/store/skills',
      '/api/store/aif/skills',
      '/api/store/aif/plugins',
      '/api/store/community/skills',
      '/api/store/mcp-servers',
      '/api/store/refresh',
    ],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'mcp.config',
    label: 'Global and workspace MCP configuration',
    runtimeRoutes: [
      '/api/mcp/config/global',
      '/api/mcp/config',
      '/api/mcp/config/global/servers',
      '/api/mcp/config/servers',
    ],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'mcp.apps',
    label: 'MCP App markers and runtime-proxied resource opening',
    runtimeRoutes: ['socket.io:tool_result.mcp_app', '/api/mcp-apps/resource'],
    clients: { desktop: true, cli: true, vscode: true },
  },
  {
    id: 'memory.workspace',
    label: 'Runtime workspace memory index and file reads',
    runtimeRoutes: ['/api/workspaces/{workspace_id}/memory'],
    clients: { desktop: true, cli: true, vscode: true },
  },
];

export const hostOnlyFeatureIds: HostOnlyFeatureId[] = [
  'desktop.git',
  'desktop.ssh',
  'desktop.handoff',
  'desktop.native_workspace_switching',
  'desktop.terminal',
  'desktop.updater',
];

export function runtimeFeatureIds(): RuntimeFeatureId[] {
  return runtimeFeatureContracts.map((feature) => feature.id);
}

export function runtimeFeaturesForClient(client: RuntimeClientId): RuntimeFeatureId[] {
  return runtimeFeatureContracts
    .filter((feature) => feature.clients[client])
    .map((feature) => feature.id);
}

export function missingRuntimeFeaturesForClient(client: RuntimeClientId): RuntimeFeatureId[] {
  const supported = new Set(runtimeFeaturesForClient(client));
  return runtimeFeatureContracts
    .map((feature) => feature.id)
    .filter((id) => !supported.has(id));
}
