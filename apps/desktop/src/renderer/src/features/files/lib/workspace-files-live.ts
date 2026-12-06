import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { WorkspaceFilesChangedPayload } from 'cairnly-runtime-bindings/socket';
import type { WorkspaceFileListResult } from '@/lib/rpc';
import { workspaceDirectoryExists } from './workspace-directory-listings';

type Watch = (listener: (event: WorkspaceFilesChangedPayload) => void) => () => void;
type Subscription = { users: number; stop: () => void };
const subscriptions = new WeakMap<QueryClient, Map<string, Subscription>>();

function affectsPathIndex(paths: Set<string>, resync: boolean): boolean {
  return resync || [...paths].some((path) => !/(^|\/)\.git\//.test(path));
}

export function affectedFileQuery(
  key: QueryKey, workspaceId: string, runtimeUrl: string,
  paths: Set<string>, resync: boolean,
): boolean {
  if (key[0] === 'workspace-file-index') {
    return key[1] === workspaceId && key[3] === runtimeUrl && affectsPathIndex(paths, resync);
  }
  if (key[0] !== 'fs-children' || key[1] !== `workspace:${workspaceId}` || key[4] !== runtimeUrl) return false;
  if (resync) return true;
  const directory = String(key[2]);
  return [...paths].some((path) => {
    const slash = path.lastIndexOf('/');
    const parent = slash === -1 ? '' : path.slice(0, slash);
    // A renamed/deleted directory also invalidates its previously loaded children.
    return parent === directory || path === directory || directory.startsWith(`${path}/`);
  });
}

/** Share one watch/refresh pipeline across Explorer, @, and Quick Open. */
export function subscribeWorkspaceFileChanges(
  client: QueryClient, workspaceId: string, runtimeUrl: string,
  watch: Watch, invalidateIndex: () => Promise<void>,
): () => void {
  let entries = subscriptions.get(client);
  if (!entries) { entries = new Map(); subscriptions.set(client, entries); }
  const key = JSON.stringify([workspaceId, runtimeUrl]);
  let subscription = entries.get(key);
  if (!subscription) {
    let disposed = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let paths = new Set<string>();
    let resync = false;
    const flush = async () => {
      timer = undefined;
      if (disposed || running) return;
      running = true;
      const changed = paths;
      const refreshAll = resync;
      paths = new Set();
      resync = false;
      const filters = {
        predicate: (query: { queryKey: QueryKey }) => affectedFileQuery(
          query.queryKey, workspaceId, runtimeUrl, changed, refreshAll,
        ),
      };
      try {
        // Retire pre-event requests before clearing both caches, so a slow
        // snapshot cannot overwrite a newer file-change notification.
        await client.cancelQueries(filters);
        if (affectsPathIndex(changed, refreshAll)) await invalidateIndex();
        if (disposed) return;
        await client.invalidateQueries({ ...filters, refetchType: 'none' });
        const refreshDirectories = async () => {
          const depth = (key: QueryKey) => key[2] ? String(key[2]).split('/').length : 0;
          const levels = [...new Set(client.getQueryCache().findAll(filters)
            .filter((query) => query.queryKey[0] === 'fs-children')
            .map((query) => depth(query.queryKey)))].sort((a, b) => a - b);
          for (const level of levels) {
            if (disposed) return;
            const listings = client.getQueryCache().findAll({
              queryKey: ['fs-children', `workspace:${workspaceId}`],
            }).filter((query) => query.queryKey[4] === runtimeUrl)
              .map((query) => query.state.data as WorkspaceFileListResult | undefined)
              .filter((data) => data && typeof data.path === 'string' && Array.isArray(data.entries));
            // Refresh parents first. A removed subtree must not issue reads
            // against vanished directories (and create desktop error banners).
            await client.refetchQueries({ type: 'active', predicate: (query) => (
              query.queryKey[0] === 'fs-children' && filters.predicate(query)
              && depth(query.queryKey) === level
              && workspaceDirectoryExists(String(query.queryKey[2]), listings)
            ) });
          }
        };
        await Promise.all([
          refreshDirectories(),
          client.refetchQueries({ type: 'active', predicate: (query) => (
            query.queryKey[0] === 'workspace-file-index' && filters.predicate(query)
          ) }),
        ]);
      } catch (error) {
        console.warn('Unable to refresh workspace files after a live change', error);
      } finally {
        running = false;
        if (!disposed && (paths.size || resync)) schedule();
      }
    };
    const schedule = () => {
      if (!timer && !running) timer = setTimeout(() => { void flush(); }, 100);
    };
    const stopWatch = watch((event) => {
      if (disposed || event.workspace_id !== workspaceId) return;
      resync ||= event.resync || Boolean(event.git);
      for (const path of event.paths) {
        // Ignore rules and tracked membership affect every row's decoration.
        // Logs, refs, objects and lock files only affect their own listings.
        if (path === '' || /(^|\/)\.gitignore$/.test(path)
          || /(^|\/)\.git(?:\/(?:index|config|config\.worktree|info\/exclude))?$/.test(path)) resync = true;
        if (!resync) paths.add(path);
        if (paths.size > 256) resync = true;
      }
      if (resync) paths.clear();
      if (paths.size || resync) schedule();
    });
    subscription = {
      users: 0,
      stop: () => { disposed = true; clearTimeout(timer); stopWatch(); },
    };
    entries.set(key, subscription);
  }
  subscription.users++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--subscription.users === 0) {
      subscription.stop();
      entries.delete(key);
    }
  };
}
