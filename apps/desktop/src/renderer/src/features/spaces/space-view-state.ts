import { createStore } from 'zustand/vanilla';
import { resolveSpaceWorkspaceId, type SpaceSummary } from '../../../../shared/space-types';
import type { CatalogKindFilter } from '../marketplace/lib/catalog';
import type { CustomizationSettings } from 'cairnly-runtime-bindings/types';
import type { MrListScope, MrPerspective } from '../mr-hub/lib/mr-perspective';

type Space = Pick<SpaceSummary, 'id' | 'workspaceIds' | 'lastActiveWorkspaceId'>;
type WorkingView = { href: string; workspaceId?: string };
export type MemoryView = { selectedKey: string | null; treeCollapsed: boolean };
type OwnedMemoryView = { spaceId: string; workspaceId: string | null; view: MemoryView };
export const DEFAULT_MEMORY_VIEW: MemoryView = { selectedKey: null, treeCollapsed: false };
export type CustomizationDraft = Partial<CustomizationSettings>;
export const EMPTY_CUSTOMIZATION_DRAFT: CustomizationDraft = {};
export type GitlabImportView = { search: string; cloneRoot: string };
export const DEFAULT_GITLAB_IMPORT_VIEW: GitlabImportView = { search: '', cloneRoot: '~/Projects' };
export type MrSortOrder = 'updated_desc' | 'updated_asc' | 'project_asc' | 'project_desc';
export type MrReviewTab = 'feedback' | 'description' | 'important' | 'all' | 'build';
export type MrReviewView = { tab: MrReviewTab | null; layout: 'unified' | 'split'; selectedPath: string | null };
export const DEFAULT_MR_REVIEW_VIEW: MrReviewView = { tab: null, layout: 'unified', selectedPath: null };
type OwnedMrReviewView = { spaceId: string; view: MrReviewView };
/** Inspection choices only; pipeline responses and logs remain in React Query. */
export type MrBuildView = { openJobKeys: string[] };
type OwnedMrBuildView = { spaceId: string; view: MrBuildView };
/** Only user-authored text and its chosen anchor, never a copied discussion. */
export type MrReviewDraft = {
  body: string;
  resolve: boolean;
  line: string;
  anchorText: string;
  side: 'auto' | 'new' | 'old';
  headSha: string | null;
};
export const EMPTY_MR_REVIEW_DRAFT: MrReviewDraft = {
  body: '', resolve: false, line: '', anchorText: '', side: 'auto', headSha: null,
};
type OwnedMrReviewDraft = { spaceId: string; draft: MrReviewDraft };
export type MrHubView = {
  scope: MrListScope;
  perspective: MrPerspective;
  pane: 'list' | 'review' | 'actions';
  search: string;
  sortOrder: MrSortOrder;
  collapsedProjects: string[];
};
export const DEFAULT_MR_HUB_VIEW: MrHubView = {
  scope: 'created_by_me', perspective: 'creator', pane: 'review', search: '', sortOrder: 'updated_desc', collapsedProjects: [],
};
export type MarketplaceView = {
  kindFilter: CatalogKindFilter;
  search: string;
  workspaceId: string | null;
};
/** The Store opens on Skills. */
export const DEFAULT_MARKETPLACE_VIEW: MarketplaceView = {
  kindFilter: 'skills', search: '', workspaceId: null,
};
const PAGE_VIEW_LIMIT = 100;

export function memoryViewKey(spaceId: string, workspaceId: string | null): string {
  return JSON.stringify([spaceId, workspaceId]);
}

/** Allowlisted navigation only: never retain credentials, endpoints or setup URLs. */
export function workingView(space: Space, href: string): WorkingView | null {
  if (!href.startsWith('/') || href.startsWith('//') || href.includes('\\')) return null;
  try {
    const url = new URL(href, 'https://desktop.invalid');
    const path = url.pathname.replace(/\/$/, '') || '/';
    const chat = /^\/workspace\/([^/]+)\/chat\/([^/]+)$/.exec(path);
    if (chat) {
      const workspaceId = decodeURIComponent(chat[1]);
      const chatId = decodeURIComponent(chat[2]);
      if (!space.workspaceIds.includes(workspaceId) || !chatId || /[/\\]/.test(chatId)) return null;
      return { href: `/workspace/${encodeURIComponent(workspaceId)}/chat/${encodeURIComponent(chatId)}`, workspaceId };
    }
    if (['/workspace', '/marketplace'].includes(path)) return { href: path };
    const search = new URLSearchParams();
    if (path === '/workspace/add') {
      const step = url.searchParams.get('step');
      if (step === 'gitlab' || step === 'exploration') search.set('step', step);
    } else if (path === '/settings') {
      const section = url.searchParams.get('section');
      if (section && /^[a-z-]+$/.test(section)) search.set('section', section);
    } else if (path === '/mr-hub') {
      for (const key of ['project', 'iid']) {
        const value = url.searchParams.get(key);
        if (value && /^\d+$/.test(value)) search.set(key, value);
      }
    } else return null;
    return { href: `${path}${search.size ? `?${search}` : ''}` };
  } catch {
    return null;
  }
}

type SpaceViewState = {
  views: Record<string, WorkingView>;
  mrHubViews: ReadonlyMap<string, MrHubView>;
  updateMrHub: (space: Space, update: (view: MrHubView) => MrHubView) => void;
  mrReviewViews: ReadonlyMap<string, OwnedMrReviewView>;
  updateMrReview: (space: Space, reviewKey: string, update: (view: MrReviewView) => MrReviewView) => void;
  mrBuildViews: ReadonlyMap<string, OwnedMrBuildView>;
  updateMrBuild: (space: Space, pipelineKey: string, update: (view: MrBuildView | null) => MrBuildView) => void;
  mrReviewDrafts: ReadonlyMap<string, OwnedMrReviewDraft>;
  updateMrReviewDraft: (space: Space, draftKey: string, update: (draft: MrReviewDraft) => MrReviewDraft) => void;
  clearMrReviewDraft: (spaceId: string, draftKey: string, expected?: MrReviewDraft) => boolean;
  gitlabImportViews: ReadonlyMap<string, GitlabImportView>;
  updateGitlabImport: (space: Space, update: (view: GitlabImportView) => GitlabImportView) => void;
  customizationDrafts: ReadonlyMap<string, CustomizationDraft>;
  updateCustomizationDraft: (space: Space, update: (draft: CustomizationDraft) => CustomizationDraft) => void;
  clearCustomizationDraft: (spaceId: string, expected?: CustomizationDraft) => void;
  memoryViews: ReadonlyMap<string, OwnedMemoryView>;
  updateMemory: (space: Space, workspaceId: string | null, update: (view: MemoryView) => MemoryView) => void;
  marketplaceViews: ReadonlyMap<string, MarketplaceView>;
  updateMarketplace: (space: Space, update: (view: MarketplaceView) => MarketplaceView) => void;
  remember: (space: Space, href: string) => void;
  restore: (space: Space) => string;
  prune: (spaces: Space[]) => void;
};

/** Renderer-owned, session-only UI preferences. A new account gets a new store. */
export function createSpaceViewStore() {
  return createStore<SpaceViewState>((set, get) => ({
    views: {},
    mrReviewDrafts: new Map(),
    updateMrReviewDraft(space, draftKey, update) {
      const key = JSON.stringify([space.id, draftKey]);
      const mrReviewDrafts = new Map(get().mrReviewDrafts);
      const draft = update(mrReviewDrafts.get(key)?.draft ?? EMPTY_MR_REVIEW_DRAFT);
      mrReviewDrafts.delete(key);
      mrReviewDrafts.set(key, { spaceId: space.id, draft: {
        body: draft.body, resolve: draft.resolve, line: draft.line,
        anchorText: draft.anchorText, side: draft.side, headSha: draft.headSha,
      } });
      if (mrReviewDrafts.size > PAGE_VIEW_LIMIT) mrReviewDrafts.delete(mrReviewDrafts.keys().next().value!);
      set({ mrReviewDrafts });
    },
    clearMrReviewDraft(spaceId, draftKey, expected) {
      const key = JSON.stringify([spaceId, draftKey]);
      const current = get().mrReviewDrafts;
      if (!current.has(key) || (expected && current.get(key)?.draft !== expected)) return false;
      const mrReviewDrafts = new Map(current);
      mrReviewDrafts.delete(key);
      set({ mrReviewDrafts });
      return true;
    },
    mrBuildViews: new Map(),
    updateMrBuild(space, pipelineKey, update) {
      const key = JSON.stringify([space.id, pipelineKey]);
      const mrBuildViews = new Map(get().mrBuildViews);
      const previous = mrBuildViews.get(key)?.view ?? null;
      const view = update(previous);
      if (previous === view) return;
      mrBuildViews.delete(key);
      mrBuildViews.set(key, { spaceId: space.id, view: {
        openJobKeys: [...new Set(view.openJobKeys)].slice(-PAGE_VIEW_LIMIT),
      } });
      if (mrBuildViews.size > PAGE_VIEW_LIMIT) mrBuildViews.delete(mrBuildViews.keys().next().value!);
      set({ mrBuildViews });
    },
    mrReviewViews: new Map(),
    updateMrReview(space, reviewKey, update) {
      const key = JSON.stringify([space.id, reviewKey]);
      const mrReviewViews = new Map(get().mrReviewViews);
      const previous = mrReviewViews.get(key)?.view ?? DEFAULT_MR_REVIEW_VIEW;
      const view = update(previous);
      if (previous.tab === view.tab && previous.layout === view.layout && previous.selectedPath === view.selectedPath) return;
      mrReviewViews.delete(key);
      mrReviewViews.set(key, { spaceId: space.id, view: { tab: view.tab, layout: view.layout, selectedPath: view.selectedPath } });
      if (mrReviewViews.size > PAGE_VIEW_LIMIT) mrReviewViews.delete(mrReviewViews.keys().next().value!);
      set({ mrReviewViews });
    },
    mrHubViews: new Map(),
    updateMrHub(space, update) {
      const mrHubViews = new Map(get().mrHubViews);
      const view = update(mrHubViews.get(space.id) ?? DEFAULT_MR_HUB_VIEW);
      mrHubViews.delete(space.id);
      mrHubViews.set(space.id, {
        scope: view.scope, perspective: view.perspective, pane: view.pane, search: view.search,
        sortOrder: view.sortOrder, collapsedProjects: view.collapsedProjects.slice(-1000),
      });
      if (mrHubViews.size > PAGE_VIEW_LIMIT) mrHubViews.delete(mrHubViews.keys().next().value!);
      set({ mrHubViews });
    },
    gitlabImportViews: new Map(),
    updateGitlabImport(space, update) {
      const gitlabImportViews = new Map(get().gitlabImportViews);
      const view = update(gitlabImportViews.get(space.id) ?? DEFAULT_GITLAB_IMPORT_VIEW);
      gitlabImportViews.delete(space.id);
      gitlabImportViews.set(space.id, { search: view.search, cloneRoot: view.cloneRoot });
      if (gitlabImportViews.size > PAGE_VIEW_LIMIT) gitlabImportViews.delete(gitlabImportViews.keys().next().value!);
      set({ gitlabImportViews });
    },
    customizationDrafts: new Map(),
    updateCustomizationDraft(space, update) {
      const customizationDrafts = new Map(get().customizationDrafts);
      const draft = update(customizationDrafts.get(space.id) ?? EMPTY_CUSTOMIZATION_DRAFT);
      customizationDrafts.delete(space.id);
      customizationDrafts.set(space.id, draft);
      if (customizationDrafts.size > PAGE_VIEW_LIMIT) customizationDrafts.delete(customizationDrafts.keys().next().value!);
      set({ customizationDrafts });
    },
    clearCustomizationDraft(spaceId, expected) {
      const current = get().customizationDrafts;
      if (!current.has(spaceId) || (expected && current.get(spaceId) !== expected)) return;
      const customizationDrafts = new Map(current);
      customizationDrafts.delete(spaceId);
      set({ customizationDrafts });
    },
    memoryViews: new Map(),
    marketplaceViews: new Map(),
    updateMarketplace(space, update) {
      const view = update(get().marketplaceViews.get(space.id) ?? DEFAULT_MARKETPLACE_VIEW);
      const marketplaceViews = new Map(get().marketplaceViews);
      marketplaceViews.delete(space.id);
      marketplaceViews.set(space.id, {
        ...view, workspaceId: view.workspaceId && space.workspaceIds.includes(view.workspaceId) ? view.workspaceId : null,
      });
      if (marketplaceViews.size > PAGE_VIEW_LIMIT) marketplaceViews.delete(marketplaceViews.keys().next().value!);
      set({ marketplaceViews });
    },
    updateMemory(space, workspaceId, update) {
      if (workspaceId !== null && !space.workspaceIds.includes(workspaceId)) return;
      const key = memoryViewKey(space.id, workspaceId);
      const previous = get().memoryViews.get(key)?.view ?? DEFAULT_MEMORY_VIEW;
      const view = update(previous);
      if (previous.selectedKey === view.selectedKey && previous.treeCollapsed === view.treeCollapsed) return;
      const memoryViews = new Map(get().memoryViews);
      memoryViews.delete(key);
      memoryViews.set(key, { spaceId: space.id, workspaceId, view });
      if (memoryViews.size > PAGE_VIEW_LIMIT) memoryViews.delete(memoryViews.keys().next().value!);
      set({ memoryViews });
    },
    remember(space, href) {
      const view = workingView(space, href);
      if (view && get().views[space.id]?.href !== view.href) {
        set(state => ({ views: { ...state.views, [space.id]: view } }));
      }
    },
    restore(space) {
      const view = get().views[space.id];
      if (view && (!view.workspaceId || space.workspaceIds.includes(view.workspaceId))) return view.href;
      const workspaceId = resolveSpaceWorkspaceId(space);
      return workspaceId ? `/workspace/${encodeURIComponent(workspaceId)}/chat/new` : '/workspace';
    },
    prune(spaces) {
      const spaceIds = spaces.map(space => space.id);
      const mrReviewDrafts = new Map([...get().mrReviewDrafts].filter(([, entry]) => spaceIds.includes(entry.spaceId)));
      if (mrReviewDrafts.size !== get().mrReviewDrafts.size) set({ mrReviewDrafts });
      const mrReviewViews = new Map([...get().mrReviewViews].filter(([, entry]) => spaceIds.includes(entry.spaceId)));
      if (mrReviewViews.size !== get().mrReviewViews.size) set({ mrReviewViews });
      const mrBuildViews = new Map([...get().mrBuildViews].filter(([, entry]) => spaceIds.includes(entry.spaceId)));
      if (mrBuildViews.size !== get().mrBuildViews.size) set({ mrBuildViews });
      const mrHubViews = new Map([...get().mrHubViews].filter(([id]) => spaceIds.includes(id)));
      if (mrHubViews.size !== get().mrHubViews.size) set({ mrHubViews });
      const gitlabImportViews = new Map([...get().gitlabImportViews].filter(([id]) => spaceIds.includes(id)));
      if (gitlabImportViews.size !== get().gitlabImportViews.size) set({ gitlabImportViews });
      const customizationDrafts = new Map([...get().customizationDrafts].filter(([id]) => spaceIds.includes(id)));
      if (customizationDrafts.size !== get().customizationDrafts.size) set({ customizationDrafts });
      const views = get().views;
      if (Object.keys(views).some(id => !spaceIds.includes(id))) {
        set({ views: Object.fromEntries(Object.entries(views).filter(([id]) => spaceIds.includes(id))) });
      }
      const memoryViews = new Map([...get().memoryViews].filter(([, entry]) => {
        const space = spaces.find(space => space.id === entry.spaceId);
        return space && (entry.workspaceId === null || space.workspaceIds.includes(entry.workspaceId));
      }));
      if (memoryViews.size !== get().memoryViews.size) set({ memoryViews });
      const marketplaceViews = new Map(get().marketplaceViews);
      let marketplaceChanged = false;
      for (const [id, view] of marketplaceViews) {
        const space = spaces.find(space => space.id === id);
        if (!space) {
          marketplaceViews.delete(id);
          marketplaceChanged = true;
        } else if (view.workspaceId && !space.workspaceIds.includes(view.workspaceId)) {
          marketplaceViews.set(id, { ...view, workspaceId: null });
          marketplaceChanged = true;
        }
      }
      if (marketplaceChanged) set({ marketplaceViews });
    },
  }));
}
