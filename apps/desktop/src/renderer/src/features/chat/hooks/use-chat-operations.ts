/**
 * Chat CRUD operations — calls the Cairnly runtime HTTP API directly from
 * the renderer using the selected workspace's explicit runtime binding.
 *
 * Replaces the IPC → ChatController proxy that used to live in the main process.
 */

import { useMemo } from 'react';
// Subpath imports to avoid pulling in node:fs-dependent modules (lifecycle/discovery)
import {
  createChat,
  updateChat,
  fetchChat,
  forkChat,
  fetchMessageVariants,
  selectVariant,
  resolveComposerPreferences,
} from 'cairnly-runtime-bindings/api';
import { recordToStructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { ChatSummary, ChatRecord, ComposerPreferences } from 'cairnly-runtime-bindings/types';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import {
  useActiveWorkspaceId,
  useRuntimeUrlForWorkspace,
  useWorkspacePath,
} from '@/providers/host-state-provider';
import { deleteChatWithUiCleanup } from '@/features/chat/delete-chat-with-cleanup';

export type ChatOperationsHook = {
  createChat(composerPreferences?: ComposerPreferences, title?: string): Promise<ChatSummary>;
  renameChat(chatId: string, title: string): Promise<ChatSummary>;
  pinChat(chatId: string, pinned: boolean): Promise<ChatSummary>;
  archiveChat(chatId: string): Promise<void>;
  forkChat(chatId: string, messageId: string): Promise<ChatSummary>;
  updatePreferences(chatId: string, prefs: ComposerPreferences): Promise<{ chat: ChatSummary; resolved: unknown }>;
  loadVariants(chatId: string, messageId: string): Promise<StructuredMessage[]>;
  confirmVariant(chatId: string, messageId: string): Promise<void>;
  fetchRecord(chatId: string): Promise<ChatRecord>;
};

const AUTO_PREFERENCES: ComposerPreferences = {
  mode: null,
  llm_id: null,
  thinking_level: null,
  extra_tool_server_ids: [],
  disabled_mcp_server_ids: [],
};

export function useChatOperations(workspaceIdOverride?: string): ChatOperationsHook {
  const activeWorkspaceId = useActiveWorkspaceId();
  const workspaceId = workspaceIdOverride ?? activeWorkspaceId;
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const workspacePath = useWorkspacePath();

  // One object per binding: ChatShell's row handlers depend on it, and a new
  // object each render re-rendered every message whenever the shell did.
  return useMemo(() => {
    const ctx = () => {
      if (!runtimeUrl || !workspaceId) throw new Error('No active workspace');
      return { url: runtimeUrl, wsId: workspaceId, cwd: workspacePath ?? workspaceId };
    };
    return {
      async createChat(composerPreferences = AUTO_PREFERENCES, title?: string) {
        const { url, wsId, cwd } = ctx();
        return createChat(url, wsId, { title: title ?? null, composerPreferences, cwd });
      },
      async renameChat(chatId: string, title: string) {
        const { url, wsId } = ctx();
        return updateChat(url, wsId, chatId, { title });
      },
      async pinChat(chatId: string, pinned: boolean) {
        const { url, wsId } = ctx();
        return updateChat(url, wsId, chatId, { isPinned: pinned });
      },
      async archiveChat(chatId: string) {
        const { url, wsId } = ctx();
        await deleteChatWithUiCleanup(url, wsId, chatId);
      },
      async forkChat(chatId: string, messageId: string) {
        const { url, wsId } = ctx();
        return forkChat(url, wsId, chatId, messageId);
      },
      async updatePreferences(chatId: string, prefs: ComposerPreferences) {
        const { url, wsId } = ctx();
        const chat = await updateChat(url, wsId, chatId, { composerPreferences: prefs });
        const resolved = await resolveComposerPreferences(url, chat.composer_preferences);
        return { chat, resolved };
      },
      async loadVariants(chatId: string, messageId: string): Promise<StructuredMessage[]> {
        const { url, wsId } = ctx();
        const records = await fetchMessageVariants(url, wsId, chatId, messageId);
        return records.map((record) => recordToStructuredMessage(record));
      },
      async confirmVariant(chatId: string, messageId: string) {
        const { url, wsId } = ctx();
        await selectVariant(url, wsId, chatId, messageId);
      },
      async fetchRecord(chatId: string) {
        const { url, wsId } = ctx();
        return fetchChat(url, wsId, chatId);
      },
    };
  }, [runtimeUrl, workspaceId, workspacePath]);
}
