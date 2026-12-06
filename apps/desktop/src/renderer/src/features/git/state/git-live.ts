import type { QueryClient } from '@tanstack/react-query';
import type { WorkspaceFilesChangedPayload } from 'cairnly-runtime-bindings/socket';
import { invalidateGitWorkspace } from './git-queries';

type Scope = 'index' | 'all';
type Watch = (listener: (event: WorkspaceFilesChangedPayload) => void) => () => void;

export function gitChangeScope(event: WorkspaceFilesChangedPayload): Scope | undefined {
  if (event.resync || event.git === 'all') return 'all';
  let scope = event.git;
  for (const path of event.paths) {
    const match = /(?:^|\/)\.git(?:\/(.*))?$/.exec(path);
    if (!match) { scope ??= 'index'; continue; }
    const metadata = match[1];
    if (metadata === undefined) return 'all'; // Init/removal or a worktree pointer.
    if (metadata.endsWith('.lock') || /^(objects|logs)(\/|$)/.test(metadata)) continue;
    if (metadata === 'index') scope ??= 'index';
    else if (/^(HEAD|packed-refs|config|config\.worktree|shallow|info\/exclude)$/.test(metadata)
      || /^(refs(?:\/|$)|rebase-|MERGE_|CHERRY_PICK_|REVERT_)/.test(metadata)) return 'all';
  }
  return scope;
}

/** Share the existing filesystem transport; serialize bursts so slow status reads aren't starved. */
function startGitChanges(
  client: QueryClient, workspaceId: string, runtimeUrl: string, watch: Watch, delay = 300,
): () => void {
  let disposed = false;
  let running = false;
  let pending: Scope | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = async () => {
    timer = undefined;
    if (disposed || running || !pending) return;
    const scope = pending;
    pending = undefined;
    running = true;
    try { await invalidateGitWorkspace(client, workspaceId, scope, runtimeUrl); }
    catch (error) { console.warn('Unable to refresh Git after filesystem changes', error); }
    finally { running = false; if (!disposed && pending) schedule(); }
  };
  const schedule = () => {
    if (!running && !timer) timer = setTimeout(() => { void flush(); }, delay);
  };
  const stop = watch(event => {
    if (disposed || event.workspace_id !== workspaceId) return;
    const scope = gitChangeScope(event);
    if (!scope) return;
    pending = pending === 'all' || scope === 'all' ? 'all' : 'index';
    schedule();
  });
  return () => { disposed = true; clearTimeout(timer); stop(); };
}

const subscriptions = new WeakMap<QueryClient, Map<string, { users: number; stop: () => void }>>();

export function subscribeGitChanges(
  client: QueryClient, workspaceId: string, runtimeUrl: string, watch: Watch, delay = 300,
): () => void {
  let entries = subscriptions.get(client);
  if (!entries) { entries = new Map(); subscriptions.set(client, entries); }
  const key = JSON.stringify([workspaceId, runtimeUrl]);
  let entry = entries.get(key);
  if (!entry) {
    entry = { users: 0, stop: startGitChanges(client, workspaceId, runtimeUrl, watch, delay) };
    entries.set(key, entry);
  }
  entry.users++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--entry.users === 0) { entry.stop(); entries.delete(key); }
  };
}
