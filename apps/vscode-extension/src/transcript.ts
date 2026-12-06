import {
  appendAssistantDelta,
  appendLine,
  applyRuntimeEventToLines,
  ensureAssistantLine,
  removeEmptyAssistantLine,
  sanitizeRuntimeDisplayText,
  type ChatRecord,
  type ChatSummary,
  type UiLine,
} from 'cairnly-runtime-bindings';

import { labelForRuntimeMode } from 'cairnly-runtime-bindings/composer-modes';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import { restoreFromRecords } from './messageBuilder.js';

export {
  appendAssistantDelta,
  appendLine,
  applyRuntimeEventToLines,
  ensureAssistantLine,
  removeEmptyAssistantLine,
};

function coerceChatMessageRecord(
  raw: Record<string, unknown>,
): import('cairnly-runtime-bindings').ChatMessageRecord | null {
  if (typeof raw.message_id === 'string' && typeof raw.role === 'string') {
    return raw as import('cairnly-runtime-bindings').ChatMessageRecord;
  }
  const data = raw.data && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : null;
  if (data && typeof data.message_id === 'string' && typeof data.role === 'string') {
    return data as import('cairnly-runtime-bindings').ChatMessageRecord;
  }
  return null;
}

function extractMessageText(message: Record<string, unknown>): string | null {
  const content = message.content;
  return typeof content === 'string' && content.trim().length > 0 ? content : null;
}

export function recordToChatSummary(record: ChatRecord): ChatSummary {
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
    cwd: record.cwd,
    mcp_config_path: record.mcp_config_path ?? null,
    instructions_path: record.instructions_path ?? null,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

export function buildFreshChatLines(chat: ChatSummary, workspacePath: string): UiLine[] {
  const modeLabel = labelForRuntimeMode(chat.composer_preferences.mode ?? null);
  const lines: UiLine[] = [
    {
      id: 'ready-0',
      kind: 'status',
      text: `Runtime ready in ${workspacePath}. Mode: ${modeLabel}.`,
    },
  ];
  for (const [index, warning] of chat.warnings.entries()) {
    lines.push({
      id: `warning-${String(index)}`,
      kind: 'status',
      text: sanitizeRuntimeDisplayText(warning),
    });
  }
  return lines;
}

export function chatMessagesToLines(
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
    if (!record) {
      continue;
    }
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
      const metadata = record.metadata ?? {};
      const name = typeof metadata.name === 'string' ? metadata.name : 'tool';
      lines.push({ id: `msg-tool-${String(index)}`, kind: 'tool', text: `Completed ${name}.` });
    }
  }

  return lines;
}

export function chatMessagesToStructuredMessages(
  messages: Array<Record<string, unknown>>,
  workspacePath: string,
): StructuredMessage[] {
  const records = messages
    .map((raw) => coerceChatMessageRecord(raw))
    .filter((record): record is import('cairnly-runtime-bindings').ChatMessageRecord => record != null);
  return restoreFromRecords(records);
}
