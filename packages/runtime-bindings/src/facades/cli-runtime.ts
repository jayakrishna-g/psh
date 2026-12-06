/**
 * CLI runtime facade — the high-level entry point for CLI clients.
 *
 * Composes `RuntimeCliAdapter`, workspace registration, `ChatSocket`,
 * `ResumableSession`, and `ChatOperations` behind a single factory.
 */

import {
  createChat,
  fetchLatestChat,
  registerWorkspace,
} from '../runtime-api/api.js';
import {
  resolveWorkspaceBinding,
} from '../workspace/discovery.js';
import {
  createLocalRuntimeCliAdapter,
  type RuntimeBootstrapOptions,
  type RuntimeCliAdapter,
} from '../node-runtime/runtime-cli.js';
import { ChatSocket } from '../streaming-core/socket.js';
import { ResumableSession } from '../streaming-core/session.js';
import { StructuredMessageBuilder } from '../chat/structured.js';
import { WorkspaceContext } from '../workspace/workspace-context.js';
import type {
  ChatSummary,
  ComposerPreferences,
} from '../core/types.js';

export type CliRuntimeOptions = {
  cwd: string;
  clientName?: string;
  bootstrap?: RuntimeBootstrapOptions;
};

export type CliRuntime = {
  ensureReady(): Promise<void>;
  restoreOrCreateChat(options?: {
    title?: string;
    composerPreferences?: ComposerPreferences;
  }): Promise<ChatSummary>;
  openSession(chatId: string): ResumableSession;
  readonly workspace: WorkspaceContext | null;
  readonly runtimeUrl: string | null;
  readonly adapter: RuntimeCliAdapter;
  dispose(): Promise<void>;
};

export async function createCliRuntime(options: CliRuntimeOptions): Promise<CliRuntime> {
  const adapter = createLocalRuntimeCliAdapter(options.bootstrap);

  let runtimeUrl: string | null = null;
  let workspace: WorkspaceContext | null = null;
  let socket: ChatSocket | null = null;

  return {
    async ensureReady() {
      runtimeUrl = await adapter.ensureReady();

      const binding = resolveWorkspaceBinding({
        cwd: options.cwd,
        hostClient: 'cli',
        clientName: options.clientName ?? 'cairnly-cli',
      });

      const response = await registerWorkspace(runtimeUrl, {
        workspace_root: binding.workspaceRoot,
        workspace_key: null,
        cwd: options.cwd,
        client_context: binding.clientContext as unknown as Record<string, unknown>,
        mcp_config_path: binding.mcpConfigPath ?? null,
        // Launching the CLI opens this folder; reconnecting an existing
        // facade must not undo a later Desktop/Coordinator archive.
        ...(workspace === null ? { restore_archived: true } : {}),
      });

      workspace = WorkspaceContext.fromRegistration(runtimeUrl, response, binding.clientContext);
    },

    async restoreOrCreateChat(chatOptions) {
      if (!runtimeUrl || !workspace) {
        throw new Error('Call ensureReady() before restoreOrCreateChat()');
      }

      const latest = await fetchLatestChat(runtimeUrl, workspace.workspaceId);
      if (latest) {
        return latest;
      }

      return createChat(runtimeUrl, workspace.workspaceId, {
        title: chatOptions?.title ?? null,
        composerPreferences: chatOptions?.composerPreferences ?? {
          mode: null,
          llm_id: null,
          extra_tool_server_ids: [],
          disabled_mcp_server_ids: [],
        },
        clientContext: workspace.clientContext,
        cwd: workspace.cwd,
      });
    },

    openSession(chatId) {
      if (!runtimeUrl) {
        throw new Error('Call ensureReady() before openSession()');
      }
      if (!socket) {
        socket = new ChatSocket({ url: runtimeUrl });
      }
      const builder = new StructuredMessageBuilder();
      return new ResumableSession(socket, chatId, builder);
    },

    get workspace() {
      return workspace;
    },

    get runtimeUrl() {
      return runtimeUrl;
    },

    get adapter() {
      return adapter;
    },

    async dispose() {
      if (socket) {
        socket.close();
        socket = null;
      }
    },
  };
}
