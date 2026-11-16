import { useCallback } from 'react';
import { useStore } from 'zustand';
import type { SpaceSummary } from '@shared/space-types';
import { useSpaceNavigation } from './SpaceNavigationProvider';
import { DEFAULT_MARKETPLACE_VIEW, DEFAULT_MEMORY_VIEW, EMPTY_CUSTOMIZATION_DRAFT, memoryViewKey, type CustomizationDraft, type MarketplaceView, type MemoryView } from './space-view-state';
import { DEFAULT_GITLAB_IMPORT_VIEW, type GitlabImportView } from './space-view-state';
import { DEFAULT_MR_HUB_VIEW, type MrHubView } from './space-view-state';
import { DEFAULT_MR_REVIEW_VIEW, type MrReviewView } from './space-view-state';
import { EMPTY_MR_REVIEW_DRAFT, type MrReviewDraft } from './space-view-state';
import type { MrBuildView } from './space-view-state';

export function useSpaceMrBuildView(space: SpaceSummary, pipelineKey: string | null) {
  const { viewStore } = useSpaceNavigation();
  const key = pipelineKey === null ? null : JSON.stringify([space.id, pipelineKey]);
  const view = useStore(viewStore, state => (key ? state.mrBuildViews.get(key)?.view : undefined) ?? null);
  const update = useCallback((update: (view: MrBuildView | null) => MrBuildView) => {
    if (pipelineKey !== null) viewStore.getState().updateMrBuild(space, pipelineKey, update);
  }, [space, pipelineKey, viewStore]);
  return [view, update] as const;
}

export function useSpaceMrReviewDraft(space: SpaceSummary, draftKey: string | null) {
  const { viewStore } = useSpaceNavigation();
  const key = draftKey === null ? null : JSON.stringify([space.id, draftKey]);
  const draft = useStore(viewStore, state => (key ? state.mrReviewDrafts.get(key)?.draft : undefined) ?? EMPTY_MR_REVIEW_DRAFT);
  const update = useCallback((patch: Partial<MrReviewDraft>) => {
    if (draftKey === null) return;
    viewStore.getState().updateMrReviewDraft(space, draftKey, draft => ({ ...draft, ...patch }));
  }, [space, draftKey, viewStore]);
  const clear = useCallback((expected?: MrReviewDraft) => {
    return draftKey !== null && viewStore.getState().clearMrReviewDraft(space.id, draftKey, expected);
  }, [space.id, draftKey, viewStore]);
  return [draft, update, clear] as const;
}

export function useSpaceMrReviewView(space: SpaceSummary, reviewKey: string) {
  const { viewStore } = useSpaceNavigation();
  const key = JSON.stringify([space.id, reviewKey]);
  const view = useStore(viewStore, state => state.mrReviewViews.get(key)?.view ?? DEFAULT_MR_REVIEW_VIEW);
  const update = useCallback((update: (view: MrReviewView) => MrReviewView) => {
    viewStore.getState().updateMrReview(space, reviewKey, update);
  }, [space, reviewKey, viewStore]);
  return [view, update] as const;
}

export function useSpaceMrHubView(space: SpaceSummary) {
  const { viewStore } = useSpaceNavigation();
  const view = useStore(viewStore, state => state.mrHubViews.get(space.id) ?? DEFAULT_MR_HUB_VIEW);
  const update = useCallback((update: (view: MrHubView) => MrHubView) => {
    viewStore.getState().updateMrHub(space, update);
  }, [space, viewStore]);
  return [view, update] as const;
}

export function useSpaceGitlabImportView(space: SpaceSummary) {
  const { viewStore } = useSpaceNavigation();
  const view = useStore(viewStore, state => state.gitlabImportViews.get(space.id) ?? DEFAULT_GITLAB_IMPORT_VIEW);
  const update = useCallback((update: (view: GitlabImportView) => GitlabImportView) => {
    viewStore.getState().updateGitlabImport(space, update);
  }, [space, viewStore]);
  return [view, update] as const;
}

export function useSpaceCustomizationDraft(space: SpaceSummary) {
  const { viewStore } = useSpaceNavigation();
  const draft = useStore(viewStore, state => state.customizationDrafts.get(space.id) ?? EMPTY_CUSTOMIZATION_DRAFT);
  const update = useCallback((update: (draft: CustomizationDraft) => CustomizationDraft) => {
    viewStore.getState().updateCustomizationDraft(space, update);
  }, [space, viewStore]);
  const clear = useCallback((expected?: CustomizationDraft) => {
    viewStore.getState().clearCustomizationDraft(space.id, expected);
  }, [space.id, viewStore]);
  return [draft, update, clear] as const;
}

/** UI choices only. The Space session owns lifetime; React Query owns content. */
export function useSpaceMemoryView(space: SpaceSummary, workspaceId: string | null) {
  const { viewStore } = useSpaceNavigation();
  const key = memoryViewKey(space.id, workspaceId);
  const view = useStore(viewStore, state => state.memoryViews.get(key)?.view ?? DEFAULT_MEMORY_VIEW);
  const update = useCallback((update: (view: MemoryView) => MemoryView) => {
    viewStore.getState().updateMemory(space, workspaceId, update);
  }, [space, viewStore, workspaceId]);
  return [view, update] as const;
}

export function useSpaceMarketplaceView(space: SpaceSummary) {
  const { viewStore } = useSpaceNavigation();
  const view = useStore(viewStore, state => state.marketplaceViews.get(space.id) ?? DEFAULT_MARKETPLACE_VIEW);
  const update = useCallback((update: (view: MarketplaceView) => MarketplaceView) => {
    viewStore.getState().updateMarketplace(space, update);
  }, [space, viewStore]);
  return [view, update] as const;
}
