import { CHAT_OPEN_TURNS, fetchChat } from 'cairnly-runtime-bindings/api';
import type { ChatRecord } from 'cairnly-runtime-bindings/types';

export async function loadChatHydrationRecord<T>(
  openChat: () => Promise<void>,
  fetchRecord: () => Promise<T>,
): Promise<T> {
  const [, record] = await Promise.all([
    openChat(),
    fetchRecord(),
  ]);
  return record;
}

/**
 * The record a transcript (re)loads: the chat's newest turns. Earlier turns
 * page in as the reader scrolls up; a re-read keeps the ones already paged
 * in (`hydrateFromRecord`), so every reload of a chat asks for the same window.
 */
export function fetchChatWindow(runtimeUrl: string, workspaceId: string, chatId: string): Promise<ChatRecord> {
  return fetchChat(runtimeUrl, workspaceId, chatId, { turns: CHAT_OPEN_TURNS });
}
