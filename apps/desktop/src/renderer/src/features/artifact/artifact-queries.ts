/**
 * Runtime data for artifacts (React Query).
 *
 * Artifacts belong to the user, not to a workspace: their files live in the
 * runtime's data dir and outlive the workspace and chat that made them. A chat
 * pane lists the artifacts made in its workspace, through that workspace's
 * runtime (`useRuntimeUrlForWorkspace`, which may be an SSH host); the
 * Artifacts page lists all of them through the local runtime (`useRuntimeUrl`).
 * So every hook takes the runtime it talks to.
 *
 * Every key starts with `artifactsQueryKey(runtimeUrl)`, so invalidating that
 * prefix — what `useArtifactToolSync` does when the agent creates or edits an
 * artifact — refreshes the lists and any open artifact at once.
 */

import { useQuery, type QueryClient } from '@tanstack/react-query';
import {
  fetchArtifact,
  fetchArtifactAssets,
  fetchArtifacts,
  fetchPublicArtifacts,
  fetchSharedArtifact,
} from 'cairnly-runtime-bindings/api';
import type {
  ArtifactDetail,
  ArtifactKind,
  ArtifactLibraryItem,
  PublicArtifact,
  PublicArtifactDetail,
  PublicArtifactPage,
} from 'cairnly-runtime-bindings/types';

import { useRuntimeUrl } from '@/providers/host-state-provider';
import { withReactions } from './artifact-reactions';

export function artifactsQueryKey(runtimeUrl: string | null) {
  return ['artifacts', runtimeUrl] as const;
}

export function artifactShareQueryKey(runtimeUrl: string | null, artifactId: string) {
  return ['artifact-share', runtimeUrl, artifactId] as const;
}

const PUBLIC_KEY = 'artifact-public';

/** Refresh every artifact list and open artifact after a write, a delete or a share change. */
export function invalidateArtifactLists(queryClient: QueryClient, runtimeUrl: string | null) {
  void queryClient.invalidateQueries({ queryKey: artifactsQueryKey(runtimeUrl) });
  void queryClient.invalidateQueries({ queryKey: [PUBLIC_KEY] });
}

/**
 * Show a vote or a copy everywhere the artifact is on screen (the gallery and
 * its open page) without refetching, which would also reorder the gallery
 * under the user's cursor: the new order appears the next time it loads.
 */
export function patchArtifactReactions(queryClient: QueryClient, runtimeUrl: string | null, fresh: PublicArtifact) {
  queryClient.setQueriesData<PublicArtifactPage>({ queryKey: [PUBLIC_KEY, runtimeUrl] }, (page) =>
    page ? { ...page, items: page.items.map((item) => withReactions(item, fresh)) } : page,
  );
  queryClient.setQueryData<PublicArtifactDetail>(['artifact-shared', runtimeUrl, fresh.share_id], (detail) =>
    detail ? withReactions(detail, fresh) : detail,
  );
}

/**
 * The user's artifacts on one runtime, most recently edited first; with a
 * `workspaceId`, only those made in that workspace.
 */
export function useArtifacts(runtimeUrl: string | null, workspaceId: string | null = null, enabled = true) {
  return useQuery<ArtifactLibraryItem[]>({
    queryKey: [...artifactsQueryKey(runtimeUrl), 'list', workspaceId],
    queryFn: () => fetchArtifacts(runtimeUrl!, workspaceId ? { workspaceIds: [workspaceId] } : {}),
    enabled: enabled && Boolean(runtimeUrl),
    staleTime: 30_000,
  });
}

/** Every artifact the user made, on the local runtime: the Artifacts page's library. */
export function useArtifactLibrary() {
  return useArtifacts(useRuntimeUrl());
}

/** One artifact with its file's content. */
export function useArtifact(runtimeUrl: string | null, artifactId: string | null) {
  return useQuery<ArtifactDetail>({
    queryKey: [...artifactsQueryKey(runtimeUrl), 'item', artifactId],
    queryFn: () => fetchArtifact(runtimeUrl!, artifactId!),
    enabled: Boolean(runtimeUrl && artifactId),
    staleTime: 30_000,
    // Keep the rendered artifact on screen while an edit reloads it.
    placeholderData: (previous) => (previous?.artifact_id === artifactId ? previous : undefined),
  });
}

const NO_ASSETS: Readonly<Record<string, string>> = Object.freeze({});

/**
 * The artifact's assets (images and fonts in its `assets/` folder) as
 * `data:` URLs by the path it references them by, for the page that shows it;
 * `count` (its `asset_count`) skips the request when there are none. Refreshed
 * with the artifact lists, so an asset the agent adds shows straight away.
 */
export function useArtifactAssets(
  runtimeUrl: string | null,
  artifactId: string | null,
  count: number | undefined,
): { assets: Readonly<Record<string, string>>; loading: boolean } {
  const query = useQuery({
    queryKey: [...artifactsQueryKey(runtimeUrl), 'assets', artifactId, count],
    queryFn: async () =>
      Object.fromEntries(
        (await fetchArtifactAssets(runtimeUrl!, artifactId!)).map((asset) => [asset.path, asset.data_url]),
      ),
    enabled: Boolean(runtimeUrl && artifactId && count),
    staleTime: 30_000,
    placeholderData: (previous) => previous,
  });
  return { assets: count ? (query.data ?? NO_ASSETS) : NO_ASSETS, loading: Boolean(count) && query.isPending };
}

/** The public gallery: artifacts anyone made public. */
export function usePublicArtifacts(kind: ArtifactKind | null, enabled: boolean) {
  const runtimeUrl = useRuntimeUrl();
  return useQuery<PublicArtifactPage>({
    queryKey: [PUBLIC_KEY, runtimeUrl, kind],
    queryFn: () => fetchPublicArtifacts(runtimeUrl!, { kind, limit: 120 }),
    enabled: enabled && Boolean(runtimeUrl),
    staleTime: 60_000,
    retry: false,
  });
}

/** A shared artifact (public, or any link the user has) with its content. */
export function useSharedArtifact(shareId: string, enabled = true) {
  const runtimeUrl = useRuntimeUrl();
  return useQuery<PublicArtifactDetail>({
    queryKey: ['artifact-shared', runtimeUrl, shareId],
    queryFn: () => fetchSharedArtifact(runtimeUrl!, shareId),
    enabled: enabled && Boolean(runtimeUrl && shareId),
    staleTime: 60_000,
    retry: false,
  });
}
