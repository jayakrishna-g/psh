/**
 * Recover a project whose workspace id the runtime folded into another.
 *
 * The runtime answers requests for a folded id with `workspace_not_found`
 * (issue #335). Main checks where the id went and swaps the stored record
 * over, which republishes the Spaces; the chat lists are then refetched
 * under both ids so the project shows its chats again.
 */

import type { QueryClient } from '@tanstack/react-query';
import { addRuntimeInterceptor } from 'cairnly-runtime-bindings/api';
import type { SpacesSnapshot } from '@shared/space-types';
import { queryKeys } from './query-keys';
import { invalidateWorkspaceChatQueries } from './workspace-chat-cache';

type FollowMovedWorkspace = (workspaceId: string) => Promise<string | null>;

/** The folded workspace id a runtime error names, if it is one. */
export function notFoundWorkspaceId(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const { status, code, details } = error as { status?: unknown; code?: unknown; details?: unknown };
  if (status !== 404 || code !== 'workspace_not_found') return null;
  const workspaceId = (details as { workspace_id?: unknown } | undefined)?.workspace_id;
  return typeof workspaceId === 'string' && workspaceId ? workspaceId : null;
}

/** After a follow finds nothing (or main cannot answer yet), how long 404s for that id are left alone. */
export const FOLLOW_RETRY_AFTER_MS = 10_000;

export function installMovedWorkspaceRecovery(
  queryClient: QueryClient,
  follow: FollowMovedWorkspace,
  intercept: typeof addRuntimeInterceptor = addRuntimeInterceptor,
  now: () => number = Date.now,
): void {
  // Every list for a folded project fails the same way, so the 404s that
  // arrive while a recovery is in flight share it. An id counts as handled
  // only once its chats were refetched under the id it moved to. A follow
  // that finds nothing, or that main cannot answer yet (runtime restarting),
  // is retried by a later 404 -- after a pause, since an id held outside the
  // stored projects can never be followed and would otherwise cost a round
  // trip on every refetch. A follow that worked but whose refetch failed is
  // not followed again (main has already renamed the record, so it would
  // find nothing); only the refetch is retried.
  const inFlight = new Set<string>();
  const refreshed = new Set<string>();
  const movedTo = new Map<string, string>();
  const retryAt = new Map<string, number>();
  intercept({
    onError(error) {
      const workspaceId = notFoundWorkspaceId(error);
      if (!workspaceId || inFlight.has(workspaceId) || refreshed.has(workspaceId)) return;
      if ((retryAt.get(workspaceId) ?? 0) > now()) return;
      inFlight.add(workspaceId);
      const known = movedTo.get(workspaceId);
      void (known ? Promise.resolve(known) : follow(workspaceId))
        .then(async (target) => {
          if (!target) {
            retryAt.set(workspaceId, now() + FOLLOW_RETRY_AFTER_MS);
            return;
          }
          movedTo.set(workspaceId, target);
          retryAt.delete(workspaceId);
          await invalidateWorkspaceChatQueries(queryClient, [workspaceId, target]);
          refreshed.add(workspaceId);
        })
        // Recovery is best effort; the original request already reported its
        // error. Leave a trace so an empty project can be told apart from a
        // recovery that failed.
        .catch((recoveryError: unknown) => {
          if (movedTo.has(workspaceId)) {
            console.warn(`[workspace] could not refetch the chats of moved workspace ${workspaceId}; the next error retries`, recoveryError);
          } else {
            retryAt.set(workspaceId, now() + FOLLOW_RETRY_AFTER_MS);
            console.warn(`[workspace] could not follow moved workspace ${workspaceId}; retrying after a pause`, recoveryError);
          }
        })
        .finally(() => inFlight.delete(workspaceId));
    },
  });
}

/** Project ids that joined or left any Space between two of main's Spaces snapshots. */
export function changedSpaceWorkspaceIds(
  previous: SpacesSnapshot | undefined,
  next: SpacesSnapshot,
): string[] {
  if (!previous) return [];
  const before = new Map(previous.spaces.map((space) => [space.id, new Set(space.workspaceIds)]));
  const changed = new Set<string>();
  for (const space of next.spaces) {
    const prior = before.get(space.id) ?? new Set<string>();
    const now = new Set(space.workspaceIds);
    for (const id of now) if (!prior.has(id)) changed.add(id);
    for (const id of prior) if (!now.has(id)) changed.add(id);
    before.delete(space.id);
  }
  for (const removed of before.values()) for (const id of removed) changed.add(id);
  return [...changed];
}

/**
 * Refetch the project lists and chat lists after a Space's project ids change.
 *
 * Main republishes the Spaces whenever its records change, for instance when
 * a project takes the id its chats moved to. The project lists are separate
 * queries; left as they were, they would still name the old ids and the
 * sidebar would match none of the Space's projects.
 */
export async function refreshChangedSpaceProjects(
  queryClient: QueryClient,
  workspaceIds: readonly string[],
): Promise<void> {
  if (workspaceIds.length === 0) return;
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
    invalidateWorkspaceChatQueries(queryClient, workspaceIds),
  ]);
}
