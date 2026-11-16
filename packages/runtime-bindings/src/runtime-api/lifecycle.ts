import {
  createChat,
  fetchChat,
  fetchLatestChat,
  fetchPinnedChats,
  isRuntimeError,
  listChats,
  registerWorkspace,
  searchChats,
  type WorkspaceCreateBody,
  type WorkspaceDetailResponse,
} from './api.js';
import { resolveWorkspaceBinding, type WorkspaceBinding } from '../workspace/discovery.js';
import { ResumableSession } from '../streaming-core/session.js';
import type { ChatSocket } from '../streaming-core/socket.js';
import {
  StructuredMessageBuilder,
  restoreStructuredMessages,
  type StructuredMessage,
} from '../chat/structured.js';
import { coerceWorkspaceHistoryLimit, WORKSPACE_HISTORY_PAGE_SIZE } from '../chat/chat-history.js';
import type {
  ChatRecord,
  ChatSummary,
  ComposerPreferences,
  RuntimeStreamEvent,
} from '../core/types.js';

export type WorkspaceHistoryState = {
  pinnedChats: ChatSummary[];
  recentChats: ChatSummary[];
  hasMore: boolean;
  limit: number;
  query: string;
};

export type ChatLifecycleOptions = {
  runtimeUrl: string;
  workspaceId: string;
  binding: WorkspaceBinding;
  composerPreferences: ComposerPreferences;
  preferredChatId?: string | null;
  title?: string | null;
};

export type WorkspaceChatSessionOptions = {
  runtimeUrl: string;
  binding: WorkspaceBinding;
  composerPreferences: ComposerPreferences;
  chatId?: string | null;
  preferredChatId?: string | null;
  forceNewChat?: boolean;
  /** Explicitly open this folder; never set for passive reconnect/recovery. */
  restoreArchived?: boolean;
  title?: string | null;
};

export type WorkspaceChatSession = {
  workspace: WorkspaceDetailResponse;
  workspaceId: string;
  chat: ChatRecord;
};

export type WorkspaceHistoryOptions = {
  runtimeUrl: string;
  workspaceId: string;
  query?: string;
  limit?: number;
};

function isRuntimeNotFoundError(error: unknown): boolean {
  if (!isRuntimeError(error) || error.status !== 404) return false;
  const message = `${error.code} ${error.message}`.toLowerCase();
  return message.includes('not_found') || message.includes('not found');
}

function dedupeChats(chats: ChatSummary[]): ChatSummary[] {
  const seen = new Set<string>();
  return chats.filter((chat) => {
    if (seen.has(chat.chat_id)) {
      return false;
    }
    seen.add(chat.chat_id);
    return true;
  });
}

export function getWorkspaceLocalToolLines(chat: ChatSummary | null): string[] {
  if (!chat || !Array.isArray(chat.local_tools) || chat.local_tools.length === 0) {
    return [];
  }
  return chat.local_tools.map((tool) => tool.alias || tool.name).filter(Boolean);
}

export function workspaceCreateBodyFromBinding(binding: WorkspaceBinding): WorkspaceCreateBody {
  return {
    workspace_root: binding.workspaceRoot,
    workspace_key: binding.scope.workspace_key ?? null,
    cwd: binding.cwd,
    client_context: binding.clientContext as unknown as Record<string, unknown>,
    mcp_config_path: binding.mcpConfigPath ?? null,
  };
}

export async function registerWorkspaceBinding(
  runtimeUrl: string,
  binding: WorkspaceBinding,
  options: { restoreArchived?: boolean } = {},
): Promise<WorkspaceDetailResponse> {
  return await registerWorkspace(runtimeUrl, {
    ...workspaceCreateBodyFromBinding(binding),
    ...(options.restoreArchived ? { restore_archived: true } : {}),
  });
}

export async function createScopedChat({
  runtimeUrl,
  workspaceId,
  binding,
  composerPreferences,
  title = null,
}: ChatLifecycleOptions): Promise<ChatSummary> {
  return await createChat(runtimeUrl, workspaceId, {
    title,
    composerPreferences,
    clientContext: binding.clientContext,
    cwd: binding.cwd,
  });
}

export async function openChatRecord(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
): Promise<ChatRecord> {
  return await fetchChat(runtimeUrl, workspaceId, chatId);
}

export async function restoreOrCreateChat({
  runtimeUrl,
  workspaceId,
  binding,
  composerPreferences,
  preferredChatId = null,
  title = null,
}: ChatLifecycleOptions): Promise<ChatRecord> {
  if (preferredChatId) {
    try {
      return await openChatRecord(runtimeUrl, workspaceId, preferredChatId);
    } catch (error) {
      if (!isRuntimeNotFoundError(error)) {
        throw error;
      }
      // Fall back to latest or fresh chat below.
    }
  }

  const latest = await fetchLatestChat(runtimeUrl, workspaceId);
  if (latest?.chat_id) {
    try {
      return await openChatRecord(runtimeUrl, workspaceId, latest.chat_id);
    } catch (error) {
      if (!isRuntimeNotFoundError(error)) {
        throw error;
      }
      // Latest summaries can briefly point at an archived/missing record.
      // Create a clean chat rather than failing workspace restore.
    }
  }

  const created = await createScopedChat({
    runtimeUrl,
    workspaceId,
    binding,
    composerPreferences,
    title,
  });
  return await fetchChat(runtimeUrl, workspaceId, created.chat_id);
}

export async function resolveWorkspaceChatSession({
  runtimeUrl,
  binding,
  composerPreferences,
  chatId = null,
  preferredChatId = null,
  forceNewChat = false,
  restoreArchived = false,
  title = null,
}: WorkspaceChatSessionOptions): Promise<WorkspaceChatSession> {
  const workspace = await registerWorkspaceBinding(runtimeUrl, binding, { restoreArchived });
  const workspaceId = workspace.workspace_id;

  if (forceNewChat) {
    const created = await createScopedChat({
      runtimeUrl,
      workspaceId,
      binding,
      composerPreferences,
      title,
    });
    return {
      workspace,
      workspaceId,
      chat: await openChatRecord(runtimeUrl, workspaceId, created.chat_id),
    };
  }

  if (chatId) {
    return {
      workspace,
      workspaceId,
      chat: await openChatRecord(runtimeUrl, workspaceId, chatId),
    };
  }

  return {
    workspace,
    workspaceId,
    chat: await restoreOrCreateChat({
      runtimeUrl,
      workspaceId,
      binding,
      composerPreferences,
      preferredChatId,
      title,
    }),
  };
}

export async function loadWorkspaceHistory({
  runtimeUrl,
  workspaceId,
  query = '',
  limit = WORKSPACE_HISTORY_PAGE_SIZE,
}: WorkspaceHistoryOptions): Promise<WorkspaceHistoryState> {
  const trimmedQuery = query.trim();
  const boundedLimit = coerceWorkspaceHistoryLimit(limit);

  const pinnedChats = await fetchPinnedChats(runtimeUrl, workspaceId);
  if (trimmedQuery) {
    const pinnedIds = new Set(pinnedChats.map((chat) => chat.chat_id));
    const searchedChats = await searchChats(runtimeUrl, workspaceId, trimmedQuery, {
      limit: boundedLimit,
    });
    const recentChats = searchedChats.filter((chat) => !pinnedIds.has(chat.chat_id));
    return {
      pinnedChats,
      recentChats,
      hasMore: searchedChats.length >= boundedLimit,
      limit: boundedLimit,
      query: trimmedQuery,
    };
  }

  const allChats = dedupeChats(
    await listChats(runtimeUrl, workspaceId, { limit: boundedLimit }),
  );
  const recentChats = allChats.filter((chat) => !chat.is_pinned);

  return {
    pinnedChats,
    recentChats,
    hasMore: allChats.length >= boundedLimit,
    limit: boundedLimit,
    query: '',
  };
}

export type SubmitChatTurnOptions = {
  socket: import('../streaming-core/socket.js').ChatSocket;
  chatId: string;
  prompt: string;
  baseMessages?: StructuredMessage[];
  includeOptimisticUserMessage?: boolean;
  mode?: string;
  parentMessageId?: string | null;
  harnessMode?: string | null;
  llmId?: string | null;
  extraToolServerIds?: string[] | null;
  builder?: StructuredMessageBuilder;
  onEvent?: (event: RuntimeStreamEvent) => void | Promise<void>;
  onMessages?: (
    messages: StructuredMessage[],
    updatedMessage: StructuredMessage | null,
    event: RuntimeStreamEvent | null,
  ) => void | Promise<void>;
};

export async function submitChatTurn({
  socket,
  chatId,
  prompt,
  baseMessages,
  includeOptimisticUserMessage,
  mode = 'append',
  parentMessageId,
  harnessMode,
  llmId,
  extraToolServerIds,
  builder = new StructuredMessageBuilder(),
  onEvent,
  onMessages,
}: SubmitChatTurnOptions): Promise<StructuredMessageBuilder> {
  if (baseMessages) {
    builder.reset(baseMessages);
  }

  const shouldAddUserMessage =
    includeOptimisticUserMessage ?? (Boolean(prompt.trim()) && mode !== 'regenerate');

  if (shouldAddUserMessage && prompt.trim()) {
    builder.addUserMessage(prompt.trim());
    await onMessages?.(builder.getMessages(), null, null);
  }

  return new Promise<StructuredMessageBuilder>((resolve, reject) => {
    const handler = (eventName: string, data: Record<string, unknown>) => {
      void (async () => {
        try {
          const event = { type: eventName, ...data } as RuntimeStreamEvent;
          await onEvent?.(event);
          const updated = builder.applyEvent(event);
          await onMessages?.(builder.getMessages(), updated, event);

          if (eventName === 'done' || eventName === 'error') {
            socket.offChatEvent(chatId, handler);
            resolve(builder);
          }
        } catch (err) {
          socket.offChatEvent(chatId, handler);
          reject(err);
        }
      })();
    };

    socket.onChatEvent(chatId, handler);

    socket.sendPrompt(chatId, prompt, {
      mode,
      parent_message_id: parentMessageId ?? undefined,
      harness_mode: harnessMode ?? undefined,
      llm_id: llmId ?? undefined,
      extra_tool_server_ids: extraToolServerIds ?? undefined,
    }).then((ack) => {
      if (!ack.accepted) {
        socket.offChatEvent(chatId, handler);
        reject(new Error(ack.error ?? 'Prompt rejected by server'));
      }
    }).catch((err) => {
      socket.offChatEvent(chatId, handler);
      reject(err);
    });
  });
}

export function restoreRecordMessages(record: ChatRecord): StructuredMessage[] {
  return restoreStructuredMessages(record.messages ?? []);
}

export function createResumableSession(
  socket: ChatSocket,
  chatId: string,
  builder?: StructuredMessageBuilder,
): ResumableSession {
  return new ResumableSession(socket, chatId, builder ?? new StructuredMessageBuilder());
}

export { resolveWorkspaceBinding };
