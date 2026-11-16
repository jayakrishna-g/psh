import type { QueryClient } from '@tanstack/react-query';
import { GC_TIMES, STALE_TIMES } from './constants';
import { queryKeys } from './query-keys';

export type RemoteWorkspaceChatEndpoint = {
  hostId: string;
  runtimeUrl: string;
  generation: number;
  workspaceIds: readonly string[];
};

export class RemoteWorkspaceChatRefreshGate {
  private readonly signatures = new Map<string, string>();
  private readonly generations = new Map<string, number>();

  shouldRefresh(endpoint: RemoteWorkspaceChatEndpoint): boolean {
    const latestGeneration = this.generations.get(endpoint.hostId);
    if (latestGeneration !== undefined && endpoint.generation < latestGeneration) {
      return false;
    }
    this.generations.set(endpoint.hostId, endpoint.generation);
    const signature = JSON.stringify([
      endpoint.runtimeUrl,
      endpoint.generation,
      [...new Set(endpoint.workspaceIds)].sort(),
    ]);
    if (this.signatures.get(endpoint.hostId) === signature) return false;
    this.signatures.set(endpoint.hostId, signature);
    return true;
  }

  reset(hostId: string): void {
    this.signatures.delete(hostId);
  }

  clear(): void {
    this.signatures.clear();
    this.generations.clear();
  }
}

export function workspaceChatCachePolicy(isRemote: boolean): {
  staleTime: number;
  gcTime: number;
} {
  return isRemote
    ? {
        staleTime: STALE_TIMES.REMOTE_WORKSPACE_CHATS,
        gcTime: GC_TIMES.REMOTE_WORKSPACE_CHATS,
      }
    : {
        staleTime: STALE_TIMES.WORKSPACE_CHATS,
        gcTime: GC_TIMES.LONG,
      };
}

export async function invalidateWorkspaceChatQueries(
  queryClient: QueryClient,
  workspaceIds: Iterable<string>,
): Promise<void> {
  const uniqueWorkspaceIds = new Set(workspaceIds);
  if (uniqueWorkspaceIds.size === 0) return;
  await Promise.all([
    ...[...uniqueWorkspaceIds].map((workspaceId) =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceChatsForWorkspace(workspaceId),
      }),
    ),
    // The flat Projects list holds these projects' chats as well.
    queryClient.invalidateQueries({ queryKey: queryKeys.crossProjectChatsAll() }),
  ]);
}
