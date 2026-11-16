/**
 * React Query hook for the workspace's flat file-path index.
 *
 * Backed by the existing main-process `fsIndexWorkspace` IPC, which runs
 * `git ls-files` (or a filesystem walk) and returns up to 25 K paths.
 * Shared by the @path picker and Quick Open. Callers pass null while closed,
 * so mounting a composer does not trigger a workspace scan.
 *
 * Freshness: the `@path` picker invalidates this query key in
 * `TriggerPickerPlugin.onOpen`, so every time the user types `@` they see
 * fresh data. While a picker is open, live filesystem notifications invalidate
 * the shared cache without eagerly loading it in closed composers.
 */

import { useQuery } from '@tanstack/react-query';
import { Fzf, type FzfResultItem } from 'fzf';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { useWorkspaceFilesLive } from '@/features/files/hooks/use-workspace-files-live';
import { workspaceFileIndexQueryOptions } from '@/features/files/lib/workspace-files-queries';

const PICKER_RESULT_LIMIT = 50;

/**
 * Returns the full `WorkspaceFileIndexResult` (not a bare `string[]`) so this
 * hook keeps the same cache shape for every picker, including truncation
 * metadata. The Runtime endpoint and workspace both scope the query.
 */
export function useWorkspacePathIndex(workspaceId: string | null | undefined) {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const visible = useConversationVisible();
  useWorkspaceFilesLive(workspaceId, runtimeUrl, visible);
  return useQuery(workspaceFileIndexQueryOptions(workspaceId ?? null, runtimeUrl, visible));
}

export type PathSuggestion = {
  /** The string inserted into the editor (e.g. `src/foo/bar.ts` or `agents`). */
  path: string;
  basename: string;
  kind: 'file' | 'directory';
  /**
   * Indices within `path` of characters that matched the user's query.
   * Only present for substring-search results; undefined for the empty
   * browse and drill-down modes. Used to render bold runs in the picker.
   */
  positions?: Set<number>;
};

/**
 * One Fzf per path list (and result limit), reused across keystrokes: the
 * constructor preprocesses every path, up to 25 K of them. A refetch brings
 * a new array, so the cache follows invalidation, and an unused list's index
 * goes with it.
 */
const pathFinders = new WeakMap<readonly string[], Map<number, Fzf<string[]>>>();

function pathFinder(paths: string[], limit: number): Fzf<string[]> {
  let byLimit = pathFinders.get(paths);
  if (!byLimit) {
    byLimit = new Map();
    pathFinders.set(paths, byLimit);
  }
  let fzf = byLimit.get(limit);
  if (!fzf) {
    fzf = new Fzf(paths, { limit, selector: (p) => p });
    byLimit.set(limit, fzf);
  }
  return fzf;
}

/**
 * Three modes:
 *
 * - **Empty query** — show top-level entries (folders + root files), like a
 *   workspace browser. Directories surface as a single entry per first
 *   segment, even though `fsIndexWorkspace` only ships leaf files.
 * - **Drill-down (`<dir>/`)** — entries directly under `<dir>/`. Triggered
 *   when the user picks a folder and we insert `@dir/` as plain text, which
 *   re-fires the typeahead with this query.
 * - **Substring search (fzf)** — Fuzzy match over the flat file index
 *   using FZF's algorithm. Returns matched char positions so the picker
 *   can render highlights. Same scoring as the terminal `fzf` tool /
 *   VS Code's Quick Open.
 */
export function derivePathSuggestions(
  paths: string[],
  query: string,
  limit = PICKER_RESULT_LIMIT,
): PathSuggestion[] {
  if (!query) return childrenOf(paths, '', limit);
  if (query.endsWith('/')) return childrenOf(paths, query, limit);

  const results: FzfResultItem<string>[] = pathFinder(paths, limit).find(query);
  return results.map((r) => {
    const slashIdx = r.item.lastIndexOf('/');
    const basename = slashIdx === -1 ? r.item : r.item.slice(slashIdx + 1);
    return {
      path: r.item,
      basename,
      kind: 'file',
      positions: r.positions,
    };
  });
}

/**
 * Returns entries (subdirectories + files) one level beneath `prefix`. Use
 * `prefix=""` for top-level entries; otherwise pass a path ending in `/`.
 *
 * `fsIndexWorkspace` only ships leaf files, so subdirectories are derived
 * from path segments under the prefix.
 */
function childrenOf(paths: string[], prefix: string, limit: number): PathSuggestion[] {
  const seen = new Map<string, PathSuggestion>();
  for (const path of paths) {
    if (prefix && !path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (!rest) continue;
    const slashIdx = rest.indexOf('/');
    if (slashIdx === -1) {
      const full = `${prefix}${rest}`;
      if (!seen.has(full)) {
        seen.set(full, { path: full, basename: rest, kind: 'file' });
      }
    } else {
      const dirName = rest.slice(0, slashIdx);
      const fullDir = `${prefix}${dirName}`;
      if (!seen.has(fullDir)) {
        seen.set(fullDir, { path: fullDir, basename: dirName, kind: 'directory' });
      }
    }
    if (seen.size >= limit) break;
  }
  return Array.from(seen.values()).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return a.basename.localeCompare(b.basename);
  });
}
