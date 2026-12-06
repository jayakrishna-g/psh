import { RUNTIME_INDEX_PENDING_HEADER, isRuntimeError, runtimeResponse } from 'cairnly-runtime-bindings/api';
import type { ChatEntry } from '@/features/chat/lib/chat-entries';

type Project = { id: string; label: string };
type RemoteHost = { connected: boolean; workspaces: readonly Project[] };
export type ChatSearchSource = { runtimeUrl: string; workspaceIds: string[] };
export type IndexedChatHit = { chat_id: string; workspace_id: string | null; title: string | null };
/** `pending`: readable chats the Runtime index has not reached yet. */
export type IndexedChatPage = { hits: IndexedChatHit[]; pending: number };

/** A search never connects SSH or falls back from a remote project to local. */
export function chatSearchSources(
  local: readonly Project[], remote: readonly RemoteHost[],
  bindings: Record<string, string | null>,
): ChatSearchSource[] {
  const sources = new Map<string, Set<string>>();
  for (const workspace of [...local, ...remote.filter(host => host.connected).flatMap(host => host.workspaces)]) {
    const url = bindings[workspace.id];
    if (!url) continue;
    const ids = sources.get(url) ?? new Set<string>();
    ids.add(workspace.id);
    sources.set(url, ids);
  }
  return [...sources].map(([runtimeUrl, ids]) => ({ runtimeUrl, workspaceIds: [...ids].sort() }));
}

export async function fetchIndexedChats(runtimeUrl: string, workspaceIds: readonly string[], query: string): Promise<IndexedChatPage> {
  const params = new URLSearchParams({ q: query, limit: '50' });
  for (const id of workspaceIds) params.append('workspace_id', id);
  try {
    const response = await runtimeResponse(runtimeUrl, `/api/chats/search?${params}`);
    // Older runtimes omit the header; their results are then final.
    const pending = Number(response.headers.get(RUNTIME_INDEX_PENDING_HEADER) ?? 0);
    return { hits: await response.json() as IndexedChatHit[], pending: Number.isSafeInteger(pending) && pending > 0 ? pending : 0 };
  } catch (error) {
    // Older connected runtimes still support the instant title/project search.
    if (isRuntimeError(error) && error.status === 404) return { hits: [], pending: 0 };
    throw error;
  }
}

export function mergeChatSearchResults(
  titles: readonly ChatEntry[], hits: readonly IndexedChatHit[], labels: ReadonlyMap<string, string>,
  current: Pick<ChatEntry, 'workspaceId' | 'chatId'> | null, untitled: string, limit: number,
): ChatEntry[] {
  const result = [...titles];
  const key = (workspaceId: string, chatId: string) => JSON.stringify([workspaceId, chatId]);
  const seen = new Set(result.map(row => key(row.workspaceId, row.chatId)));
  for (const hit of hits) {
    if (!hit.workspace_id || !labels.has(hit.workspace_id)) continue;
    const id = key(hit.workspace_id, hit.chat_id);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push({
      workspaceId: hit.workspace_id, chatId: hit.chat_id, title: hit.title ?? untitled,
      workspaceLabel: labels.get(hit.workspace_id) ?? null,
      current: current?.workspaceId === hit.workspace_id && current.chatId === hit.chat_id,
    });
  }
  return result.slice(0, limit);
}
