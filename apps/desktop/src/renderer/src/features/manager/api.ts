import { fetchChat, runtimeJson } from 'cairnly-runtime-bindings/api';
import type { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '../../lib/query-keys';

export type ManagerSession = { chat_id: string; workspace_id: string; workspace_root: string };
export type ManagerSettings = { enabled: boolean; llm_id: string | null; last_checked_at: string | null };

// Serialize flag writes so a slower enable cannot overwrite a later disable.
const flagWrites = new Map<string, Promise<unknown>>();
export async function synchronizeManagerFeature(
  runtimeUrl: string, enabled: boolean, isCurrent: () => boolean = () => true,
): Promise<ManagerSettings> {
  const previous = flagWrites.get(runtimeUrl) ?? Promise.resolve();
  const write = previous.catch(() => {}).then(() => {
    if (!isCurrent()) throw new Error('Space Assistant feature synchronization was superseded.');
    return runtimeJson<ManagerSettings>(runtimeUrl, '/api/manager/settings', { method: 'PUT', body: { enabled } });
  });
  flagWrites.set(runtimeUrl, write);
  try { return await write; }
  finally { if (flagWrites.get(runtimeUrl) === write) flagWrites.delete(runtimeUrl); }
}

/** A cold GET may predate the flag write; it cannot replace the confirmed policy. */
export async function synchronizeManagerFeatureSettings(
  client: QueryClient, runtimeUrl: string, userId: string, enabled: boolean, isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) return;
  const settings = await synchronizeManagerFeature(runtimeUrl, enabled, isCurrent);
  if (!isCurrent()) return;
  const queryKey = ['manager-settings', runtimeUrl, userId];
  await client.cancelQueries({ queryKey, exact: true });
  if (!isCurrent()) return;
  client.setQueryData(queryKey, settings);
}

export function openManager(runtimeUrl: string, llmId: string, workerMode: string) {
  return runtimeJson<ManagerSession>(runtimeUrl, '/api/manager/session', {
    method: 'POST', body: { llm_id: llmId, worker_mode: workerMode },
  });
}

export async function refreshManagerLists(client: QueryClient): Promise<void> {
  await Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.workspaces() }),
    client.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() }),
    client.invalidateQueries({ queryKey: queryKeys.recycleBin() }),
  ]);
}

/** IPC owns the records; compare committed snapshots before cleaning removed projects. */
export async function reconcileManagerWorkspacesAndRefresh(
  client: QueryClient,
  ports: { list(): Promise<Array<{ id: string }>>; reconcile(): Promise<boolean> },
  isCurrent: () => boolean,
  onRemoved: (workspaceId: string) => Promise<void>,
): Promise<boolean> {
  if (!isCurrent()) return false;
  // Another window may have replayed the removal before this one's IPC read.
  const cached = client.getQueryData<Array<{ id: string }>>(queryKeys.workspaces()) ?? [];
  const before = new Set([
    ...cached.map(workspace => workspace?.id).filter((id): id is string => typeof id === 'string'),
    ...(await ports.list()).map(workspace => workspace.id),
  ]);
  if (!isCurrent()) return false;
  const changed = await ports.reconcile();
  if (!isCurrent()) return false;
  const remaining = new Set((await ports.list()).map(workspace => workspace.id));
  if (!isCurrent()) return false;
  const removed = [...before].filter(workspaceId => !remaining.has(workspaceId));
  for (const workspaceId of removed) {
    if (!isCurrent()) return false;
    await onRemoved(workspaceId);
  }
  if (!isCurrent()) return false;
  if (changed || removed.length > 0) await refreshManagerLists(client);
  return isCurrent() && changed;
}

type ManagerStreamSnapshot = { statusByChatId: Record<string, string> };
type OpenChatTarget = { workspaceId: string; chatId: string };

/** Archive receipts may be old; only the current durable status can close a tab. */
export async function refreshOpenChatArchiveState(
  runtimeUrl: string,
  targets: readonly OpenChatTarget[],
  onArchived: (target: OpenChatTarget) => void,
  isCurrent: (target: OpenChatTarget) => boolean,
): Promise<void> {
  await Promise.all(targets.map(async target => {
    if (!isCurrent(target)) return;
    try {
      const record = await fetchChat(runtimeUrl, target.workspaceId, target.chatId);
      if (isCurrent(target) && record.chat_id === target.chatId && record.status === 'archived') onArchived(target);
    } catch (error) {
      if (isCurrent(target)) console.warn('[manager-thread] Open-chat archive refresh failed', error);
    }
  }));
}

/** Refresh on actual terminal stream changes, including partially failed turns. */
export function subscribeManagerTurnRefresh(
  client: QueryClient,
  runtimeUrl: string,
  userId: string,
  store: { subscribe(listener: (next: ManagerStreamSnapshot, previous: ManagerStreamSnapshot) => void): () => void },
  afterRefresh?: (isCurrent: () => boolean) => Promise<void>,
): () => void {
  let disposed = false;
  const unsubscribe = store.subscribe((next, previous) => {
    if (next.statusByChatId === previous.statusByChatId) return;
    const sessions = client.getQueriesData<ManagerSession>({ queryKey: ['manager-session', runtimeUrl, userId] });
    const finished = sessions.some(([, session]) => {
      if (!session) return false;
      const key = `${session.workspace_id}\u001f${session.chat_id}`;
      const status = next.statusByChatId[key];
      return (status === 'done' || status === 'error') && status !== previous.statusByChatId[key];
    });
    if (!finished) return;
    void (async () => {
      await client.invalidateQueries({ queryKey: ['manager-navigation', runtimeUrl, userId] });
      if (!disposed) await refreshManagerLists(client);
      if (!disposed) await afterRefresh?.(() => !disposed);
    })().catch(error => console.warn('[manager-thread] List refresh failed', error));
  });
  return () => { disposed = true; unsubscribe(); };
}
