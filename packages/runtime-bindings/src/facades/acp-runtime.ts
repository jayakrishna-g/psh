/**
 * ACP runtime facade — high-level entry point for ACP adapter clients.
 *
 * ACP is multi-session: each ACP session maps to a separate chat in a
 * workspace.  The facade handles per-session workspace registration and
 * event subscription.
 */

import {
  createChat,
  fetchChat,
  registerWorkspace,
} from '../runtime-api/api.js';
import {
  resolveWorkspaceBinding,
} from '../workspace/discovery.js';
import {
  createLocalRuntimeCliAdapter,
  type RuntimeBootstrapOptions,
} from '../node-runtime/runtime-cli.js';
import { ChatSocket, type ChatEventHandler } from '../streaming-core/socket.js';
import { WorkspaceContext } from '../workspace/workspace-context.js';
import type {
  ChatRecord,
  ChatSummary,
  ComposerPreferences,
} from '../core/types.js';

export type AcpRuntimeOptions = {
  /** RuntimeCliAdapter bootstrap options. */
  bootstrap?: RuntimeBootstrapOptions;
};

export type AcpRuntime = {
  /** Ensure daemon is running. */
  ensureReady(): Promise<void>;

  /** Create a new session (chat) in the workspace rooted at `cwd`. */
  createSession(
    cwd: string,
    options?: {
      title?: string;
      composerPreferences?: ComposerPreferences;
      clientName?: string;
    },
  ): Promise<ChatSummary>;

  /** Load an existing session by chat ID. */
  loadSession(chatId: string): Promise<ChatRecord>;

  /** Subscribe to raw stream events for a chat. Returns an unsubscribe function. */
  subscribeToEvents(
    chatId: string,
    handler: ChatEventHandler,
  ): () => void;

  /** Send a prompt to a chat. */
  sendRawPrompt(
    chatId: string,
    text: string,
    options?: {
      mode?: string;
      parentMessageId?: string;
      harnessMode?: string;
      /** @deprecated legacy routing key — use `harnessMode` instead */
      service?: string;
      llmId?: string;
    },
  ): Promise<void>;

  /** Respond to an elicitation request. */
  respondToElicitation(
    elicitationId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>,
  ): void;

  /** The runtime URL after ensureReady(). */
  readonly runtimeUrl: string | null;

  /** Tear down sockets and adapter state. */
  dispose(): Promise<void>;
};

export async function createAcpRuntime(options: AcpRuntimeOptions = {}): Promise<AcpRuntime> {
  const adapter = createLocalRuntimeCliAdapter(options.bootstrap);

  let runtimeUrl: string | null = null;
  let socket: ChatSocket | null = null;
  const workspaces = new Map<string, WorkspaceContext>();

  function getSocket(): ChatSocket {
    if (!runtimeUrl) {
      throw new Error('Call ensureReady() before using ACP runtime');
    }
    if (!socket) {
      socket = new ChatSocket({ url: runtimeUrl });
    }
    return socket;
  }

  return {
    async ensureReady() {
      runtimeUrl = await adapter.ensureReady();
    },

    async createSession(cwd, sessionOptions) {
      if (!runtimeUrl) {
        throw new Error('Call ensureReady() before createSession()');
      }

      const binding = resolveWorkspaceBinding({
        cwd,
        hostClient: 'acp',
        clientName: sessionOptions?.clientName ?? 'cairnly-acp',
      });

      const response = await registerWorkspace(runtimeUrl, {
        workspace_root: binding.workspaceRoot,
        cwd,
        client_context: binding.clientContext as unknown as Record<string, unknown>,
        mcp_config_path: binding.mcpConfigPath ?? null,
      });

      const wsContext = WorkspaceContext.fromRegistration(runtimeUrl, response, binding.clientContext);

      const chat = await createChat(runtimeUrl, wsContext.workspaceId, {
        title: sessionOptions?.title ?? null,
        composerPreferences: sessionOptions?.composerPreferences ?? {
          mode: null,
          llm_id: null,
          extra_tool_server_ids: [],
          disabled_mcp_server_ids: [],
        },
        clientContext: binding.clientContext,
        cwd,
      });

      workspaces.set(chat.chat_id, wsContext);
      return chat;
    },

    async loadSession(chatId) {
      if (!runtimeUrl) {
        throw new Error('Call ensureReady() before loadSession()');
      }
      const ws = workspaces.get(chatId);
      if (!ws) {
        throw new Error(`No workspace context for chat ${chatId}. Call createSession() first.`);
      }
      return fetchChat(runtimeUrl, ws.workspaceId, chatId);
    },

    subscribeToEvents(chatId, handler) {
      const sock = getSocket();
      sock.onChatEvent(chatId, handler);
      return () => sock.offChatEvent(chatId, handler);
    },

    async sendRawPrompt(chatId, text, promptOptions) {
      const sock = getSocket();
      await sock.sendPrompt(chatId, text, {
        mode: promptOptions?.mode ?? 'append',
        parent_message_id: promptOptions?.parentMessageId,
        harness_mode: promptOptions?.harnessMode ?? promptOptions?.service,
        llm_id: promptOptions?.llmId,
      });
    },

    respondToElicitation(elicitationId, action, content) {
      const sock = getSocket();
      sock.respondToElicitation(elicitationId, action, content);
    },

    get runtimeUrl() {
      return runtimeUrl;
    },

    async dispose() {
      if (socket) {
        socket.close();
        socket = null;
      }
      workspaces.clear();
    },
  };
}
