import { useMemo } from 'react';
import type { ChatSummary } from 'cairnly-runtime-bindings';

/** The fields of a chat record the composer and its Tools dialog read. */
export type ComposerChat = Pick<
  ChatSummary,
  'chat_id' | 'workspace_id' | 'workspace_root' | 'composer_preferences' | 'local_tools'
> & Partial<Pick<ChatSummary, 'metadata'>>;

/**
 * The composer's view of a chat record. A streaming turn replaces the record
 * on every agent step (usage totals, todos) without touching these fields,
 * so the memoized composer holds still through the turn instead of
 * re-rendering every control in it.
 */
export function useComposerChat(chat: ChatSummary | null): ComposerChat | null {
  const chatId = chat?.chat_id;
  const workspaceId = chat?.workspace_id;
  const workspaceRoot = chat?.workspace_root;
  const preferences = chat?.composer_preferences;
  const localTools = chat?.local_tools;
  const internalPurpose = chat?.metadata?.cairnly_internal_purpose;
  return useMemo(() => {
    if (chatId === undefined || preferences === undefined || localTools === undefined) return null;
    return {
      chat_id: chatId,
      workspace_id: workspaceId,
      workspace_root: workspaceRoot,
      composer_preferences: preferences,
      local_tools: localTools,
      metadata: internalPurpose === undefined ? undefined : { cairnly_internal_purpose: internalPurpose },
    };
  }, [chatId, internalPurpose, localTools, preferences, workspaceId, workspaceRoot]);
}
