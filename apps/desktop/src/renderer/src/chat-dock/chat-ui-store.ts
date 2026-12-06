/**
 * Persisted renderer-owned chat UI state.
 *
 * This store owns only layout and view preferences for the chat workbench.
 * Runtime data (messages, streams, approvals, PTYs, workspaces) stays in the
 * stream manager, React Query, or Electron main-process services.
 */

import { normalizeSecondarySidebarView, type SecondarySidebarView } from './secondary-navigation-tools';
import type { SerializedDockview } from 'dockview';
import { create } from 'zustand';
import { persist, type PersistStorage, type StorageValue } from 'zustand/middleware';

export type PaneToolId = 'terminal' | 'git' | 'browser' | 'plan' | 'artifacts' | 'todo' | 'memory' | 'tasks' | 'subagent' | 'background' | 'monitor' | 'files' | 'mcpApp';

export type ChatSidePanelState = {
  miniDockState?: unknown;
  activeTool?: PaneToolId;
  browserUrl?: string;
  /** Last file opened in the integrated file viewer (workspace-relative).
   *  Seeds the viewer's initial selection on mount / chat re-open. */
  filePath?: string;
  /** Right-hand file tree visibility inside the Files workbench. */
  fileTreeVisible?: boolean;
  /** Preferred file tree width in pixels; preserved across panel resizing. */
  fileTreeWidth?: number;
  /** Width of the single tools container as a fraction of the conversation area. */
  sidePanelWidth?: number;
  secondarySidebarView?: SecondarySidebarView;
  /** Whether the tools side-dock was collapsed (no tool group visible) when
   *  the chat was last closed. Captured live at interaction time — a
   *  freshly-restored group's `isVisible` is not reliable yet, so restore
   *  drives tools visibility from this flag rather than the layout. */
  toolsCollapsed?: boolean;
};

export type PaneState = {
  workspaceId: string;
  chatId: string;
  // Legacy pane-owned side panel fields. New writes go to
  // chatSidePanels[(workspaceId, chatId)] so chat switches do not inherit
  // another chat's side panel.
  miniDockState?: unknown;
  activeTool?: PaneToolId;
  browserUrl?: string;
};

export const MAX_COMPOSER_DRAFTS = 100;
export const CHAT_UI_PERSIST_INTERVAL_MS = 1_000;

type StringStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type BufferedJsonPersistStorage<State> = PersistStorage<State> & {
  flush: () => void;
  cancelPending: () => void;
};

export function createBufferedJsonPersistStorage<State>(
  getStorage: () => StringStorage,
  flushIntervalMs = CHAT_UI_PERSIST_INTERVAL_MS,
): BufferedJsonPersistStorage<State> {
  let pending: { name: string; value: StorageValue<State> } | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let idleHandle: number | null = null;

  const cancelScheduled = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (idleHandle !== null) {
      cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
  };

  const writePending = (): void => {
    const write = pending;
    if (!write) return;
    pending = null;
    try {
      getStorage().setItem(write.name, JSON.stringify(write.value));
    } catch (error) {
      pending = write;
      console.warn('[chat-ui] could not persist renderer state', error);
    }
  };

  // The serialize + localStorage write is synchronous main-thread work that
  // grows with the persisted record, so after the coalescing interval it
  // waits for an idle period instead of landing mid-interaction (e.g. in
  // the middle of a typing burst); the timeout bounds staleness.
  const writePendingWhenIdle = (): void => {
    if (typeof requestIdleCallback !== 'function') {
      writePending();
      return;
    }
    idleHandle = requestIdleCallback(() => {
      idleHandle = null;
      writePending();
    }, { timeout: flushIntervalMs });
  };

  const flush = (): void => {
    cancelScheduled();
    writePending();
  };

  return {
    getItem: (name) => {
      if (pending?.name === name) return pending.value;
      try {
        const serialized = getStorage().getItem(name);
        return serialized ? JSON.parse(serialized) as StorageValue<State> : null;
      } catch (error) {
        console.warn('[chat-ui] could not hydrate renderer state', error);
        return null;
      }
    },
    setItem: (name, value) => {
      pending = { name, value };
      if (flushTimer !== null || idleHandle !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        writePendingWhenIdle();
      }, Math.max(0, flushIntervalMs));
    },
    removeItem: (name) => {
      if (pending?.name === name) {
        pending = null;
        cancelScheduled();
      }
      try {
        getStorage().removeItem(name);
      } catch (error) {
        console.warn('[chat-ui] could not clear persisted renderer state', error);
      }
    },
    flush,
    cancelPending: () => {
      pending = null;
      cancelScheduled();
    },
  };
}

type ChatUiState = {
  chatDockLayout: SerializedDockview | null;
  /**
   * Session-only: the chat dock opens fresh panes on every mount and never
   * restores earlier ones, so a pane state kept across a reload could only
   * ever be stale. Hence neither persisted nor hydrated.
   */
  panes: Record<string, PaneState>;
  chatSidePanels: Record<string, ChatSidePanelState>;
  composerDrafts: Record<string, string>;

  setChatDockLayout: (layout: SerializedDockview) => void;
  clearChatDockLayout: () => void;
  getPaneState: (paneId: string) => PaneState | null;
  getAllPaneStates: () => Record<string, PaneState>;
  setPaneState: (paneId: string, state: PaneState) => void;
  patchPaneState: (paneId: string, patch: Partial<PaneState>) => void;
  removePaneState: (paneId: string) => void;
  clearPaneStates: () => void;
  getChatSidePanelState: (workspaceId: string, chatId: string) => ChatSidePanelState | null;
  patchChatSidePanelState: (workspaceId: string, chatId: string, patch: Partial<ChatSidePanelState>) => void;
  clearChatSidePanelState: (workspaceId: string, chatId: string) => void;
  getComposerDraft: (workspaceId: string | null, chatId: string) => string;
  setComposerDraft: (workspaceId: string | null, chatId: string, draft: string) => void;
  clearComposerDraft: (workspaceId: string | null, chatId: string) => void;
  removeChatScopedUiState: (workspaceId: string, chatId: string) => void;
  removeWorkspaceScopedUiState: (workspaceId: string) => void;
  /** A project now goes by another id: its drafts, side panels and panes follow. */
  renameWorkspaceScopedUiState: (from: string, to: string) => void;
};

type ChatUiPersistedState = Pick<
  ChatUiState,
  'chatDockLayout' | 'chatSidePanels' | 'composerDrafts'
>;

const PANE_TOOL_IDS: readonly PaneToolId[] = [
  'terminal',
  'git',
  'browser',
  'plan',
  'artifacts',
  'todo',
  'memory',
  'tasks',
  'subagent',
  'background',
  'monitor',
  'files',
];

const PERSISTED_STATE_VERSION = 4;

function chatSidePanelKey(workspaceId: string, chatId: string): string {
  return JSON.stringify([workspaceId, chatId]);
}

function composerDraftKey(workspaceId: string | null, chatId: string): string {
  return JSON.stringify([workspaceId, chatId]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseComposerDraft(raw: unknown): { text: string; legacyUpdatedAt: number | null } | null {
  if (typeof raw === 'string') {
    return raw.length > 0 ? { text: raw, legacyUpdatedAt: null } : null;
  }
  if (!isRecord(raw) || typeof raw.text !== 'string' || raw.text.length === 0) {
    return null;
  }
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
    ? raw.updatedAt
    : 0;
  return { text: raw.text, legacyUpdatedAt: updatedAt };
}

export function normalizeComposerDrafts(
  value: unknown,
): Record<string, string> {
  if (!isRecord(value)) return {};

  const entries = Object.entries(value).flatMap(([key, raw], index) => {
    const draft = parseComposerDraft(raw);
    return draft ? [{ key, index, ...draft }] : [];
  });

  // Emit oldest→newest so the trailing slice keeps the newest drafts —
  // the invariant version-4 maps maintain via insertion order (the LRU
  // reinsertion in setComposerDraft appends the newest last). Legacy
  // version-3 metadata records carried explicit timestamps instead (and
  // were stored newest-first), so order those by timestamp and keep them
  // before any plain strings a version-4 session has already written.
  const ordered = entries.sort((left, right) => {
    if (left.legacyUpdatedAt !== null && right.legacyUpdatedAt !== null) {
      return left.legacyUpdatedAt - right.legacyUpdatedAt || right.index - left.index;
    }
    if (left.legacyUpdatedAt !== null) return -1;
    if (right.legacyUpdatedAt !== null) return 1;
    return left.index - right.index;
  });
  return Object.fromEntries(
    ordered.slice(-MAX_COMPOSER_DRAFTS).map(({ key, text }) => [key, text]),
  );
}

function scopedKeyBelongsToWorkspace(key: string, workspaceId: string): boolean {
  try {
    const parsed = JSON.parse(key) as unknown;
    return Array.isArray(parsed) && parsed[0] === workspaceId;
  } catch {
    return false;
  }
}

function withoutWorkspaceEntries<T>(
  entries: Record<string, T>,
  workspaceId: string,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(entries).filter(([key]) => !scopedKeyBelongsToWorkspace(key, workspaceId)),
  );
}

/**
 * Entries keyed `[workspaceId, chatId]` moved from one workspace id to
 * another; an entry already under the new key wins. The same object when
 * nothing moved.
 */
export function withWorkspaceEntriesRenamed<T>(
  entries: Record<string, T>,
  from: string,
  to: string,
): Record<string, T> {
  if (!Object.keys(entries).some((key) => scopedKeyBelongsToWorkspace(key, from))) return entries;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (!scopedKeyBelongsToWorkspace(key, from)) {
      next[key] = value;
      continue;
    }
    const [, chatId] = JSON.parse(key) as [string, string];
    const target = JSON.stringify([to, chatId]);
    if (!(target in entries)) next[target] = value;
  }
  return next;
}

const RETIRED_SIDEBAR_KEYS = ['secondarySidebarAutoHide', 'secondarySidebarOpen'] as const;

/**
 * The sidebar once tucked itself away on hover, then sat behind a rail that put
 * it away. It now follows the tab in view, so neither choice is kept.
 */
export function dropRetiredSidebarState(
  panels: Record<string, ChatSidePanelState>,
): Record<string, ChatSidePanelState> {
  let next: Record<string, ChatSidePanelState> | null = null;
  for (const [key, panel] of Object.entries(panels)) {
    if (!isRecord(panel) || !RETIRED_SIDEBAR_KEYS.some((name) => name in panel)) continue;
    const rest: Record<string, unknown> = { ...panel };
    for (const name of RETIRED_SIDEBAR_KEYS) delete rest[name];
    next ??= { ...panels };
    next[key] = rest as ChatSidePanelState;
  }
  return next ?? panels;
}

function isPaneToolId(value: unknown): value is PaneToolId {
  return typeof value === 'string' && PANE_TOOL_IDS.includes(value as PaneToolId);
}

function legacySidePanelStateFromPane(pane: Record<string, unknown>): ChatSidePanelState | null {
  const state: ChatSidePanelState = {};
  if ('miniDockState' in pane && pane.miniDockState !== undefined) {
    state.miniDockState = pane.miniDockState;
  }
  if (isPaneToolId(pane.activeTool)) {
    state.activeTool = pane.activeTool;
  }
  if (typeof pane.browserUrl === 'string') {
    state.browserUrl = pane.browserUrl;
  }
  return Object.keys(state).length > 0 ? state : null;
}

function mergeSidePanelState(
  legacy: ChatSidePanelState,
  existing?: ChatSidePanelState,
): ChatSidePanelState {
  const merged: ChatSidePanelState = {};
  const miniDockState = existing?.miniDockState ?? legacy.miniDockState;
  const activeTool = existing?.activeTool ?? legacy.activeTool;
  const browserUrl = existing?.browserUrl ?? legacy.browserUrl;
  const filePath = existing?.filePath ?? legacy.filePath;
  const fileTreeVisible = existing?.fileTreeVisible ?? legacy.fileTreeVisible;
  const fileTreeWidth = existing?.fileTreeWidth ?? legacy.fileTreeWidth;
  const sidePanelWidth = existing?.sidePanelWidth ?? legacy.sidePanelWidth;
  const secondarySidebarView = existing?.secondarySidebarView ?? legacy.secondarySidebarView;
  const toolsCollapsed = existing?.toolsCollapsed ?? legacy.toolsCollapsed;

  if (miniDockState !== undefined) merged.miniDockState = miniDockState;
  if (activeTool !== undefined) merged.activeTool = activeTool;
  if (browserUrl !== undefined) merged.browserUrl = browserUrl;
  if (filePath !== undefined) merged.filePath = filePath;
  if (fileTreeVisible !== undefined) merged.fileTreeVisible = fileTreeVisible;
  if (fileTreeWidth !== undefined) merged.fileTreeWidth = fileTreeWidth;
  if (sidePanelWidth !== undefined) merged.sidePanelWidth = sidePanelWidth;
  if (secondarySidebarView !== undefined) merged.secondarySidebarView = normalizeSecondarySidebarView(secondarySidebarView);
  if (toolsCollapsed !== undefined) merged.toolsCollapsed = toolsCollapsed;

  return merged;
}

export function migrateChatUiStateForStorage(persisted: unknown): unknown {
  if (!isRecord(persisted)) return persisted;

  const panes = isRecord(persisted.panes)
    ? persisted.panes as Record<string, unknown>
    : {};
  const chatSidePanels: Record<string, ChatSidePanelState> = isRecord(persisted.chatSidePanels)
    ? { ...(persisted.chatSidePanels as Record<string, ChatSidePanelState>) }
    : {};
  const composerDrafts = normalizeComposerDrafts(persisted.composerDrafts);

  for (const [key, panel] of Object.entries(chatSidePanels)) {
    if (!isRecord(panel) || panel.secondarySidebarView === undefined) continue;
    chatSidePanels[key] = {
      ...panel,
      secondarySidebarView: normalizeSecondarySidebarView(panel.secondarySidebarView),
    };
  }

  for (const pane of Object.values(panes)) {
    if (!isRecord(pane)) continue;
    if (typeof pane.workspaceId !== 'string' || typeof pane.chatId !== 'string') continue;

    const legacySidePanel = legacySidePanelStateFromPane(pane);
    if (!legacySidePanel) continue;

    const key = chatSidePanelKey(pane.workspaceId, pane.chatId);
    chatSidePanels[key] = mergeSidePanelState(legacySidePanel, chatSidePanels[key]);
  }

  return {
    ...persisted,
    chatDockLayout: null,
    chatSidePanels,
    composerDrafts,
  };
}

const chatUiStorage = createBufferedJsonPersistStorage<ChatUiPersistedState>(() => localStorage);

type ComposerDraftLifecycleRegistration = {
  workspaceId: string | null;
  chatId: string;
  flush: () => void;
  discard: () => void;
};

const composerDraftLifecycles = new Set<ComposerDraftLifecycleRegistration>();

/**
 * Registers one mounted composer's pending-draft controls. App lifecycle
 * flushes pull the latest draft before writing; deletion discards pending work
 * so a later timer or unmount cleanup cannot recreate removed state.
 */
export function registerChatUiDraftLifecycle(
  workspaceId: string | null,
  chatId: string,
  flush: () => void,
  discard: () => void,
): () => void {
  const registration = { workspaceId, chatId, flush, discard };
  composerDraftLifecycles.add(registration);
  return () => composerDraftLifecycles.delete(registration);
}

function discardComposerDraftLifecycles(
  matches: (registration: ComposerDraftLifecycleRegistration) => boolean,
): void {
  for (const registration of composerDraftLifecycles) {
    if (!matches(registration)) continue;
    try {
      registration.discard();
    } catch (error) {
      console.warn('[chat-ui] draft discard failed', error);
    }
  }
}

export function flushChatUiPersistence(): void {
  for (const registration of composerDraftLifecycles) {
    try {
      registration.flush();
    } catch (error) {
      console.warn('[chat-ui] draft flush failed', error);
    }
  }
  chatUiStorage.flush();
}

export function initializeChatUiPersistence(): () => void {
  const flush = (): void => flushChatUiPersistence();
  const flushWhenHidden = (): void => {
    if (document.visibilityState === 'hidden') flush();
  };

  window.addEventListener('beforeunload', flush);
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', flushWhenHidden);

  return () => {
    window.removeEventListener('beforeunload', flush);
    window.removeEventListener('pagehide', flush);
    document.removeEventListener('visibilitychange', flushWhenHidden);
    flush();
  };
}

export const useChatUiStore = create<ChatUiState>()(
  persist<ChatUiState, [], [], ChatUiPersistedState>(
    (set, get) => ({
      chatDockLayout: null,
      panes: {},
      chatSidePanels: {},
      composerDrafts: {},

      setChatDockLayout: (layout) => set({ chatDockLayout: layout }),
      clearChatDockLayout: () => set({ chatDockLayout: null }),
      getPaneState: (paneId) => get().panes[paneId] ?? null,
      getAllPaneStates: () => ({ ...get().panes }),
      setPaneState: (paneId, state) =>
        set((current) => ({
          panes: { ...current.panes, [paneId]: state },
        })),
      patchPaneState: (paneId, patch) =>
        set((current) => {
          const prev = current.panes[paneId];
          if (!prev) return current;
          return {
            panes: {
              ...current.panes,
              [paneId]: { ...prev, ...patch },
            },
          };
        }),
      removePaneState: (paneId) =>
        set((current) => {
          if (!(paneId in current.panes)) return current;
          const next = { ...current.panes };
          delete next[paneId];
          return { panes: next };
        }),
      clearPaneStates: () => set({ panes: {} }),
      getChatSidePanelState: (workspaceId, chatId) =>
        get().chatSidePanels[chatSidePanelKey(workspaceId, chatId)] ?? null,
      patchChatSidePanelState: (workspaceId, chatId, patch) =>
        set((current) => {
          const key = chatSidePanelKey(workspaceId, chatId);
          return {
            chatSidePanels: {
              ...current.chatSidePanels,
              [key]: {
                ...current.chatSidePanels[key],
                ...patch,
              },
            },
          };
        }),
      clearChatSidePanelState: (workspaceId, chatId) =>
        set((current) => {
          const key = chatSidePanelKey(workspaceId, chatId);
          if (!(key in current.chatSidePanels)) return current;
          const next = { ...current.chatSidePanels };
          delete next[key];
          return { chatSidePanels: next };
        }),
      getComposerDraft: (workspaceId, chatId) =>
        get().composerDrafts[composerDraftKey(workspaceId, chatId)] ?? '',
      setComposerDraft: (workspaceId, chatId, draft) =>
        set((current) => {
          const key = composerDraftKey(workspaceId, chatId);
          const currentDraft = current.composerDrafts[key];
          if (!draft) {
            if (!currentDraft) return current;
            const composerDrafts = { ...current.composerDrafts };
            delete composerDrafts[key];
            return { composerDrafts };
          }
          if (currentDraft === draft) return current;
          const composerDrafts = { ...current.composerDrafts };
          // Reinsert an updated key so object insertion order acts as an LRU
          // cursor without storing per-draft timestamps.
          if (currentDraft) delete composerDrafts[key];
          composerDrafts[key] = draft;
          return {
            composerDrafts: Object.keys(composerDrafts).length <= MAX_COMPOSER_DRAFTS
              ? composerDrafts
              : normalizeComposerDrafts(composerDrafts),
          };
        }),
      clearComposerDraft: (workspaceId, chatId) =>
        get().setComposerDraft(workspaceId, chatId, ''),
      removeChatScopedUiState: (workspaceId, chatId) => {
        discardComposerDraftLifecycles(
          (registration) =>
            registration.workspaceId === workspaceId && registration.chatId === chatId,
        );
        set((current) => {
          const key = composerDraftKey(workspaceId, chatId);
          const hasDraft = key in current.composerDrafts;
          const hasSidePanel = key in current.chatSidePanels;
          if (!hasDraft && !hasSidePanel) return current;

          const composerDrafts = { ...current.composerDrafts };
          const chatSidePanels = { ...current.chatSidePanels };
          delete composerDrafts[key];
          delete chatSidePanels[key];
          return { composerDrafts, chatSidePanels };
        });
      },
      renameWorkspaceScopedUiState: (from, to) => {
        if (from === to) return;
        // Land what a mounted composer still holds under the old id first.
        for (const registration of composerDraftLifecycles) {
          if (registration.workspaceId !== from) continue;
          try {
            registration.flush();
          } catch (error) {
            console.warn('[chat-ui] draft flush failed', error);
          }
        }
        set((current) => {
          const composerDrafts = withWorkspaceEntriesRenamed(current.composerDrafts, from, to);
          const chatSidePanels = withWorkspaceEntriesRenamed(current.chatSidePanels, from, to);
          const movedPane = Object.values(current.panes).some((pane) => pane.workspaceId === from);
          if (composerDrafts === current.composerDrafts && chatSidePanels === current.chatSidePanels && !movedPane) {
            return current;
          }
          const panes = movedPane
            ? Object.fromEntries(Object.entries(current.panes).map(([paneId, pane]) => [
              paneId,
              pane.workspaceId === from ? { ...pane, workspaceId: to } : pane,
            ]))
            : current.panes;
          return { composerDrafts, chatSidePanels, panes };
        });
      },
      removeWorkspaceScopedUiState: (workspaceId) => {
        discardComposerDraftLifecycles(
          (registration) => registration.workspaceId === workspaceId,
        );
        set((current) => {
          const composerDrafts = withoutWorkspaceEntries(current.composerDrafts, workspaceId);
          const chatSidePanels = withoutWorkspaceEntries(current.chatSidePanels, workspaceId);
          if (
            Object.keys(composerDrafts).length === Object.keys(current.composerDrafts).length
            && Object.keys(chatSidePanels).length === Object.keys(current.chatSidePanels).length
          ) {
            return current;
          }
          return { composerDrafts, chatSidePanels };
        });
      },
    }),
    {
      name: 'cairnly:renderer:chat-ui:v1',
      version: PERSISTED_STATE_VERSION,
      storage: chatUiStorage,
      partialize: (state) => ({
        chatDockLayout: state.chatDockLayout,
        chatSidePanels: state.chatSidePanels,
        composerDrafts: state.composerDrafts,
      }),
      // Accept any persisted shape (including unversioned legacy records);
      // Zustand's default shallow merge fills missing fields from defaults.
      migrate: (persisted) => migrateChatUiStateForStorage(persisted) as ChatUiPersistedState,
      // Normalize on every hydration, including same-version records where
      // Zustand does not invoke `migrate`.
      merge: (persisted, current) => {
        const stored = isRecord(persisted) ? persisted : {};
        return {
          ...current,
          ...stored,
          // Earlier versions stored pane states, which never outlive a session
          // (their side-panel fields moved to chatSidePanels in migrate).
          panes: current.panes,
          chatSidePanels: dropRetiredSidebarState(
            isRecord(stored.chatSidePanels) ? stored.chatSidePanels as Record<string, ChatSidePanelState> : current.chatSidePanels,
          ),
          composerDrafts: normalizeComposerDrafts(stored.composerDrafts),
        } as ChatUiState;
      },
    },
  ),
);
