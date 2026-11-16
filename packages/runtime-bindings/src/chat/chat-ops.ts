/**
 * ChatOperations — workspace-scoped CRUD wrappers for chat management.
 *
 * Every method takes `runtimeUrl` + `workspaceId` as the first two parameters.
 */
import {
  deleteChat,
  fetchMessageVariants,
  forkChat,
  resolveComposerPreferences,
  selectVariant,
  updateChat,
} from '../runtime-api/api.js';
import {
  createScopedChat,
  loadWorkspaceHistory,
  openChatRecord,
  restoreOrCreateChat,
  restoreRecordMessages,
  resolveWorkspaceChatSession,
  type WorkspaceHistoryState,
} from '../runtime-api/lifecycle.js';
import { WORKSPACE_HISTORY_PAGE_SIZE } from './chat-history.js';
import type { StructuredMessage } from './structured.js';
import type { WorkspaceBinding } from '../workspace/discovery.js';
import type {
  ChatRecord,
  ChatSummary,
  ComposerPreferences,
  ResolveComposerPayload,
  UiLine,
} from '../core/types.js';
import type { WorkspaceDetailResponse } from '../runtime-api/api.js';

type LogFn = (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void;

const noopLog: LogFn = () => {};

export type RestoreChatResult = {
  chat: ChatSummary;
  lines: UiLine[];
  messages: StructuredMessage[];
};

export type RestoreWorkspaceChatResult = RestoreChatResult & {
  workspace: WorkspaceDetailResponse;
  workspaceId: string;
};

export type SyncChatResult = {
  summary: ChatSummary;
  resolved: ResolveComposerPayload;
  rawMessages: unknown[];
  structuredMessages: StructuredMessage[];
  lines: UiLine[];
};

function recordToChatSummary(record: ChatRecord): ChatSummary {
  return {
    chat_id: record.chat_id,
    title: record.title,
    status: record.status,
    is_pinned: record.is_pinned,
    metadata: record.metadata,
    extra: record.extra,
    model: record.model,
    composer_preferences: record.composer_preferences,
    client_context: record.client_context,
    scope: record.scope,
    tool_count: typeof record.tool_count === 'number' ? record.tool_count : 0,
    local_tools: Array.isArray(record.local_tools) ? record.local_tools : [],
    warnings: Array.isArray(record.warnings) ? record.warnings : [],
    pending_plan_slug: record.pending_plan_slug,
    cwd: record.cwd,
    mcp_config_path: record.mcp_config_path,
    instructions_path: record.instructions_path,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

function buildFreshChatLines(chat: ChatSummary, workspacePath: string): UiLine[] {
  const lines: UiLine[] = [
    {
      id: 'ready-0',
      kind: 'status',
      text: `Runtime ready in ${workspacePath}. Mode: ${chat.composer_preferences.mode ?? 'default'}.`,
    },
  ];
  for (const [index, warning] of chat.warnings.entries()) {
    lines.push({
      id: `warning-${String(index)}`,
      kind: 'status',
      text: warning,
    });
  }
  return lines;
}

function chatMessagesToLines(
  messages: Array<Record<string, unknown>>,
  workspacePath: string,
): UiLine[] {
  const lines: UiLine[] = [
    {
      id: 'restored-0',
      kind: 'status',
      text: `Restored chat in ${workspacePath}.`,
    },
  ];

  for (const [index, raw] of messages.entries()) {
    const record = coerceChatMessageRecord(raw);
    if (!record) continue;

    const role = record.role;
    if (role === 'user') {
      const content = extractMessageText(record as unknown as Record<string, unknown>);
      if (content) {
        lines.push({ id: `msg-user-${String(index)}`, kind: 'user', text: content });
      }
      continue;
    }
    if (role === 'assistant') {
      const content = extractMessageText(record as unknown as Record<string, unknown>);
      if (content) {
        lines.push({ id: `msg-assistant-${String(index)}`, kind: 'assistant', text: content });
      }
      continue;
    }
    if (role === 'tool') {
      const metadata = (record as Record<string, unknown>).metadata ?? {};
      const name = typeof (metadata as Record<string, unknown>).name === 'string'
        ? (metadata as Record<string, unknown>).name as string
        : 'tool';
      lines.push({ id: `msg-tool-${String(index)}`, kind: 'tool', text: `Completed ${name}.` });
    }
  }

  return lines;
}

function coerceChatMessageRecord(
  raw: Record<string, unknown>,
): { message_id: string; role: string; [key: string]: unknown } | null {
  if (typeof raw.message_id === 'string' && typeof raw.role === 'string') {
    return raw as { message_id: string; role: string; [key: string]: unknown };
  }
  const data = raw.data && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : null;
  if (data && typeof data.message_id === 'string' && typeof data.role === 'string') {
    return data as { message_id: string; role: string; [key: string]: unknown };
  }
  return null;
}

function extractMessageText(message: Record<string, unknown>): string | null {
  const content = message.content;
  return typeof content === 'string' && content.trim().length > 0 ? content : null;
}

export { recordToChatSummary, buildFreshChatLines, chatMessagesToLines };

export function restoreChatResultFromRecord(record: ChatRecord, workspacePath: string): RestoreChatResult {
  const summary = recordToChatSummary(record);
  const rawMessages = record.messages ?? [];

  return {
    chat: summary,
    lines: rawMessages.length > 0
      ? chatMessagesToLines(rawMessages as Array<Record<string, unknown>>, workspacePath)
      : buildFreshChatLines(summary, workspacePath),
    messages: restoreRecordMessages(record),
  };
}

export class ChatOperations {
  // Accepted for callers that pass a logger; nothing here logs yet.
  protected readonly log: LogFn;

  constructor(log: LogFn = noopLog) {
    this.log = log;
  }

  async restoreOrCreate(
    runtimeUrl: string,
    workspaceId: string,
    binding: WorkspaceBinding,
    storedChatId: string | null,
    forceNewChat: boolean,
    composerPreferences: ComposerPreferences,
    workspacePath: string,
  ): Promise<RestoreChatResult> {
    const record = forceNewChat
      ? await openChatRecord(
          runtimeUrl,
          workspaceId,
          (await createScopedChat({ runtimeUrl, workspaceId, binding, composerPreferences })).chat_id,
        )
      : await restoreOrCreateChat({
          runtimeUrl,
          workspaceId,
          binding,
          composerPreferences,
          preferredChatId: storedChatId,
        });

    return restoreChatResultFromRecord(record, workspacePath);
  }

  async restoreWorkspaceSession(
    runtimeUrl: string,
    binding: WorkspaceBinding,
    storedChatId: string | null,
    forceNewChat: boolean,
    composerPreferences: ComposerPreferences,
    workspacePath: string,
    restoreArchived = false,
  ): Promise<RestoreWorkspaceChatResult> {
    const session = await resolveWorkspaceChatSession({
      runtimeUrl,
      binding,
      composerPreferences,
      preferredChatId: forceNewChat ? null : storedChatId,
      forceNewChat,
      restoreArchived,
    });

    return {
      ...restoreChatResultFromRecord(session.chat, workspacePath),
      workspace: session.workspace,
      workspaceId: session.workspaceId,
    };
  }

  async syncChatRecord(
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
    workspacePath: string,
  ): Promise<SyncChatResult> {
    const record = await openChatRecord(runtimeUrl, workspaceId, chatId);
    const summary = recordToChatSummary(record);
    const resolved = await resolveComposerPreferences(runtimeUrl, summary.composer_preferences);
    const rawMessages = record.messages ?? [];
    const structuredMessages = restoreRecordMessages(record);

    return {
      summary,
      resolved,
      rawMessages,
      structuredMessages,
      lines: chatMessagesToLines(rawMessages as Array<Record<string, unknown>>, workspacePath),
    };
  }

  async refreshRecentChats(
    runtimeUrl: string,
    workspaceId: string,
    query: string,
    limit = WORKSPACE_HISTORY_PAGE_SIZE,
  ): Promise<WorkspaceHistoryState> {
    return loadWorkspaceHistory({
      runtimeUrl,
      workspaceId,
      query,
      limit,
    });
  }

  async createChat(
    runtimeUrl: string,
    workspaceId: string,
    binding: WorkspaceBinding,
    composerPreferences: ComposerPreferences,
  ): Promise<ChatSummary> {
    return createScopedChat({ runtimeUrl, workspaceId, binding, composerPreferences });
  }

  async renameChat(
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
    title: string,
  ): Promise<ChatSummary> {
    return updateChat(runtimeUrl, workspaceId, chatId, { title });
  }

  async pinChat(
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
    pinned: boolean,
  ): Promise<void> {
    await updateChat(runtimeUrl, workspaceId, chatId, { isPinned: pinned });
  }

  async archiveChat(
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
  ): Promise<void> {
    await deleteChat(runtimeUrl, workspaceId, chatId);
  }

  async forkChat(
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
    messageId: string,
  ): Promise<ChatSummary> {
    return forkChat(runtimeUrl, workspaceId, chatId, messageId);
  }

  async loadVariants(
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
    messageId: string,
  ): Promise<StructuredMessage[]> {
    const variants = await fetchMessageVariants(runtimeUrl, workspaceId, chatId, messageId);
    return restoreStructuredMessagesFromRecords(variants);
  }

  async selectVariant(
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
    messageId: string,
  ): Promise<void> {
    await selectVariant(runtimeUrl, workspaceId, chatId, messageId);
  }

  async updateComposerPreferences(
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
    preferences: ComposerPreferences,
  ): Promise<{ chat: ChatSummary; resolved: ResolveComposerPayload }> {
    const updatedChat = await updateChat(runtimeUrl, workspaceId, chatId, {
      composerPreferences: preferences,
    });
    const resolved = await resolveComposerPreferences(runtimeUrl, updatedChat.composer_preferences);
    return { chat: updatedChat, resolved };
  }

  async autoNameChat(
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
    prompt: string,
    maxLength: number,
  ): Promise<string> {
    const autoTitle = prompt.trim().replace(/\s+/g, ' ').slice(0, maxLength);
    // A stand-in: the runtime still replaces it with one from the chat's model.
    await updateChat(runtimeUrl, workspaceId, chatId, { title: autoTitle, titleIsPlaceholder: true });
    return autoTitle;
  }
}

// Internal import for loadVariants
import { restoreStructuredMessages as restoreStructuredMessagesFromRecords } from './structured.js';
