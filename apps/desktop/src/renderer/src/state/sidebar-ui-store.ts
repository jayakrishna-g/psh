/**
 * Persisted renderer-owned sidebar UI state.
 *
 * Main-process workspace records remain in Electron-store and are exposed to
 * the renderer through IPC/React Query. This store keeps only shell affordances
 * such as collapsed state and expanded workspace rows.
 */

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

export const SIDEBAR_WIDTH_DEFAULT = 248;
export const SIDEBAR_WIDTH_MIN = 208;
export const SIDEBAR_WIDTH_MAX = 420;

export type SidebarWorkspaceSortMode = 'name' | 'recent' | 'created';
export const DEFAULT_SIDEBAR_WORKSPACE_SORT_MODE: SidebarWorkspaceSortMode = 'recent';

/**
 * How the Projects section lists chats: as one inbox across every project
 * (the default, shelved by what needs the user), under their project, or as
 * scheduled runs folded under the task that made them -- which also drops
 * every other chat, so it reads as a filter as much as a grouping.
 */
export type SidebarProjectGrouping = 'project' | 'none' | 'scheduled';
export const SIDEBAR_PROJECT_GROUPINGS: SidebarProjectGrouping[] = ['project', 'none', 'scheduled'];
export function isSidebarProjectGrouping(value: unknown): value is SidebarProjectGrouping {
  return typeof value === 'string'
    && (SIDEBAR_PROJECT_GROUPINGS as string[]).includes(value);
}
export const DEFAULT_SIDEBAR_PROJECT_GROUPING: SidebarProjectGrouping = 'project';

function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)));
}

type SidebarUiState = {
  sidebarOpen: boolean;
  sidebarWidth: number;
  expandedWorkspaceIds: string[];
  collapsedSectionIds: string[];
  workspaceSectionOrder: string[];
  projectGrouping: SidebarProjectGrouping;
  /** Orders projects while grouped, and chats in the flat list. */
  projectSortMode: SidebarWorkspaceSortMode;
  pinnedWorkspaceIds: string[];
  /** Scheduled-task groups the user opened. Tracks the *expanded* set,
   *  not the collapsed one: a task with 32 runs should start folded. */
  expandedScheduledTaskIds: string[];
  /** Whether the inbox's Done shelf is open; it starts collapsed to a count. */
  doneShelfExpanded: boolean;

  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  toggleWorkspaceExpanded: (workspaceId: string) => void;
  expandWorkspace: (workspaceId: string) => void;
  expandWorkspaces: (workspaceIds: string[]) => void;
  collapseWorkspace: (workspaceId: string) => void;
  collapseWorkspaces: (workspaceIds: string[]) => void;
  clearExpandedWorkspaces: () => void;
  toggleSectionCollapsed: (sectionId: string) => void;
  setWorkspaceSectionOrder: (sectionIds: string[]) => void;
  setProjectGrouping: (grouping: SidebarProjectGrouping) => void;
  setProjectSortMode: (mode: SidebarWorkspaceSortMode) => void;
  toggleWorkspacePinned: (workspaceId: string) => void;
  toggleScheduledTaskExpanded: (taskKey: string) => void;
  setDoneShelfExpanded: (expanded: boolean) => void;
};

// The store hydrates from localStorage while this module loads, so everything
// its migration reads is defined above it.
const SORT_MODES: readonly SidebarWorkspaceSortMode[] = ['name', 'recent', 'created'];

/**
 * Brings any earlier persisted shape to v5: the one Projects sort comes from
 * v2's Local section (or v1's single mode), and every list moves to project
 * grouping once (v5, undoing v4's move to the inbox); choosing the flat inbox
 * after that is kept.
 */
export function migrateSidebarUiState(persisted: unknown): SidebarUiState {
  const previous = (persisted ?? {}) as Partial<SidebarUiState> & {
    workspaceSortMode?: SidebarWorkspaceSortMode;
    workspaceSortModes?: Record<string, SidebarWorkspaceSortMode>;
  };
  const {
    workspaceSortMode: legacyMode,
    workspaceSortModes: legacyModes,
    ...current
  } = previous;
  const carried = current.projectSortMode ?? legacyModes?.local ?? legacyMode;
  return {
    ...current,
    projectGrouping: DEFAULT_SIDEBAR_PROJECT_GROUPING,
    doneShelfExpanded: current.doneShelfExpanded === true,
    projectSortMode: carried && SORT_MODES.includes(carried)
      ? carried
      : DEFAULT_SIDEBAR_WORKSPACE_SORT_MODE,
  } as SidebarUiState;
}

export const useSidebarUiStore = create<SidebarUiState>()(
  persist(
    (set) => ({
      sidebarOpen: true,
      sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
      expandedWorkspaceIds: [],
      collapsedSectionIds: [],
      workspaceSectionOrder: [],
      projectGrouping: DEFAULT_SIDEBAR_PROJECT_GROUPING,
      projectSortMode: DEFAULT_SIDEBAR_WORKSPACE_SORT_MODE,
      pinnedWorkspaceIds: [],
      expandedScheduledTaskIds: [],
      doneShelfExpanded: false,

      setSidebarOpen: (open) => set({ sidebarOpen: open }),
      setSidebarWidth: (width) => set({ sidebarWidth: clampSidebarWidth(width) }),
      toggleWorkspaceExpanded: (workspaceId) =>
        set((current) => {
          const exists = current.expandedWorkspaceIds.includes(workspaceId);
          return {
            expandedWorkspaceIds: exists
              ? current.expandedWorkspaceIds.filter((id) => id !== workspaceId)
              : [...current.expandedWorkspaceIds, workspaceId],
          };
        }),
      expandWorkspace: (workspaceId) =>
        set((current) => {
          if (current.expandedWorkspaceIds.includes(workspaceId)) return current;
          return { expandedWorkspaceIds: [...current.expandedWorkspaceIds, workspaceId] };
        }),
      expandWorkspaces: (workspaceIds) =>
        set((current) => {
          const next = new Set(current.expandedWorkspaceIds);
          for (const workspaceId of workspaceIds) next.add(workspaceId);
          return { expandedWorkspaceIds: Array.from(next) };
        }),
      collapseWorkspace: (workspaceId) =>
        set((current) => ({
          expandedWorkspaceIds: current.expandedWorkspaceIds.filter((id) => id !== workspaceId),
        })),
      collapseWorkspaces: (workspaceIds) =>
        set((current) => {
          const ids = new Set(workspaceIds);
          return {
            expandedWorkspaceIds: current.expandedWorkspaceIds.filter((id) => !ids.has(id)),
          };
        }),
      clearExpandedWorkspaces: () => set({ expandedWorkspaceIds: [] }),
      toggleSectionCollapsed: (sectionId) =>
        set((current) => {
          const exists = current.collapsedSectionIds.includes(sectionId);
          return {
            collapsedSectionIds: exists
              ? current.collapsedSectionIds.filter((id) => id !== sectionId)
              : [...current.collapsedSectionIds, sectionId],
          };
        }),
      setWorkspaceSectionOrder: (sectionIds) => set({ workspaceSectionOrder: sectionIds }),
      setProjectGrouping: (grouping) => set({ projectGrouping: grouping }),
      setProjectSortMode: (mode) => set({ projectSortMode: mode }),
      toggleScheduledTaskExpanded: (taskKey) =>
        set((current) => {
          const exists = current.expandedScheduledTaskIds.includes(taskKey);
          return {
            expandedScheduledTaskIds: exists
              ? current.expandedScheduledTaskIds.filter((id) => id !== taskKey)
              : [...current.expandedScheduledTaskIds, taskKey],
          };
        }),
      toggleWorkspacePinned: (workspaceId) =>
        set((current) => {
          const exists = current.pinnedWorkspaceIds.includes(workspaceId);
          return {
            pinnedWorkspaceIds: exists
              ? current.pinnedWorkspaceIds.filter((id) => id !== workspaceId)
              : [...current.pinnedWorkspaceIds, workspaceId],
          };
        }),
      setDoneShelfExpanded: (expanded) => set({ doneShelfExpanded: expanded }),
    }),
    {
      name: 'cairnly:renderer:sidebar-ui:v1',
      // v2 kept one sort mode per section; v3 has one for the Projects section
      // (the Local section's mode carries over) and adds grouping; v4 moves
      // every list to the inbox once; v5 moves every list back to project
      // grouping once.
      version: 5,
      storage: createJSONStorage(() => localStorage),
      migrate: (persisted) => migrateSidebarUiState(persisted),
    },
  ),
);
