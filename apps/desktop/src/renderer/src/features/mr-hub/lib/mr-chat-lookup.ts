import { listChats } from 'cairnly-runtime-bindings/api';
import type { MergeRequestSummary } from '../types';
export { findMrWorkspace, mrChatKey } from './mr-chat-identity';

export type MrChatRecord = {
  workspaceId: string;
  chatId: string;
  checkoutPath?: string | null;
  hostId?: string | null;
};

/**
 * Read only from the verified checkout workspace. The caller's Space query
 * owns caching; an old sessionStorage entry is never action authority.
 */
export async function resolveExistingMrChat(
  runtimeUrl: string,
  mr: MergeRequestSummary,
  workspaceId: string,
  checkoutPath: string,
  hostId?: string | null,
  options?: { networkTimeoutMs?: number },
): Promise<MrChatRecord | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const chats = await Promise.race([
      listChats(runtimeUrl, workspaceId, { limit: 30 }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('MR chat lookup timed out. Retry before starting a chat.')), options?.networkTimeoutMs ?? 30_000);
      }),
    ]);
    // Legacy MR chats have a title convention, not durable MR metadata. Scope
    // that fallback to the exact Runtime workspace, never a global chat list.
    const match = chats.filter(chat => chat.title?.startsWith(`MR !${mr.iid}:`))
      .sort((a, b) => new Date(b.updated_at ?? 0).getTime() - new Date(a.updated_at ?? 0).getTime())[0];
    return match ? { workspaceId, chatId: match.chat_id, checkoutPath, hostId: hostId ?? null } : null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
