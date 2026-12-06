import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import {
  createEmptySidebarState,
  type HostToWebviewMessage,
  type SidebarViewState,
} from '../../shared/protocol';

import type { ComposerPreferences } from 'cairnly-runtime-bindings';
import { useClientViewState } from 'cairnly-runtime-bindings/react';
import {
  buildNextComposerPreferences as buildNextCoreComposerPreferences,
  ClientViewStateStore,
  normalizeClientViewState,
} from 'cairnly-runtime-bindings/view-state';
import { isRuntimePanelTab, type RuntimePanelTab } from './runtimePanel';

/* ─── Store Types ─── */

type ViewStore = {
  // UI-only state (local to webview)
  input: string;
  showHistory: boolean;
  isNewChatMode: boolean;
  runtimePanelTab: RuntimePanelTab | null;
  focusRequestKey: number;

  // Actions
  applyHostMessage: (message: HostToWebviewMessage) => void;
  setInput: (value: string) => void;
  setShowHistory: (value: boolean) => void;
  toggleHistory: () => void;
  setIsNewChatMode: (value: boolean) => void;
  setRuntimePanelTab: (value: RuntimePanelTab | null) => void;
  incrementFocusKey: () => void;
  prefillComposer: (prompt: string, focus: boolean) => void;
};

/* ─── Store ─── */

type VsCodeApi = {
  postMessage: (message: unknown) => void;
  getState: <T>() => T | undefined;
  setState: (state: unknown) => void;
};

type PersistedUiState = {
  runtimePanelTab: RuntimePanelTab | null;
};

type PersistedWebviewState = {
  view?: SidebarViewState;
  ui?: Partial<PersistedUiState>;
};

let _vscode: VsCodeApi | null = null;

/** Must be called once before restorePersistedState */
export function initVsCodeApi(api: VsCodeApi): void {
  _vscode = api;
}

function getVsCodeApi(): VsCodeApi {
  if (!_vscode) {
    throw new Error('initVsCodeApi must be called before using the store');
  }
  return _vscode;
}

const initialView: SidebarViewState = {
  ...normalizeClientViewState(createEmptySidebarState()),
  lines: [{ id: 'boot-0', kind: 'status', text: 'Waiting for extension host…' }],
};

const viewStateStore = new ClientViewStateStore({ initialState: initialView });
const selectWholeView = (state: SidebarViewState) => state;

export function getViewSnapshot(): SidebarViewState {
  return viewStateStore.getSnapshot();
}

export function useViewState(): SidebarViewState {
  return useClientViewState(viewStateStore, selectWholeView);
}

function currentPersistedUiState(): PersistedUiState {
  return {
    runtimePanelTab: useViewStore.getState().runtimePanelTab,
  };
}

function persistWebviewState(ui: PersistedUiState = currentPersistedUiState()): void {
  try {
    getVsCodeApi().setState({
      view: viewStateStore.getSnapshot(),
      ui,
    });
  } catch {
    // Ignore — may not be available during tests
  }
}

export const useViewStore = create<ViewStore>()(
  subscribeWithSelector((set, get) => ({
    input: '',
    showHistory: true,
    isNewChatMode: false,
    runtimePanelTab: null,
    focusRequestKey: 0,

    // Host message handler (replaces reduceHostMessage)
    applyHostMessage: (message: HostToWebviewMessage) => {
      const reduction = viewStateStore.applyMessage(message);
      if (!reduction.changed) return;
      if (message.type === 'initState' || message.type === 'statePatch') {
        set({ isNewChatMode: false });
      }
    },

    // UI actions
    setInput: (value: string) => set({ input: value }),
    setShowHistory: (value: boolean) => set({ showHistory: value }),
    toggleHistory: () => set((s) => ({ showHistory: !s.showHistory })),
    setIsNewChatMode: (value: boolean) => set({ isNewChatMode: value }),
    setRuntimePanelTab: (value: RuntimePanelTab | null) => {
      set({ runtimePanelTab: value });
      persistWebviewState({ runtimePanelTab: value });
    },
    incrementFocusKey: () => set((s) => ({ focusRequestKey: s.focusRequestKey + 1 })),
    prefillComposer: (prompt: string, focus: boolean) => {
      set({
        input: prompt,
        showHistory: false,
        isNewChatMode: false,
        ...(focus ? { focusRequestKey: get().focusRequestKey + 1 } : {}),
      });
    },
  })),
);

// Persist the shared host-synced view state back into VS Code's webview state.
viewStateStore.subscribe(() => {
  persistWebviewState();
});

// Restore from vscode state on init
export function restorePersistedState(): void {
  try {
    const saved = getVsCodeApi().getState<PersistedWebviewState>();
    if (saved?.view) {
      viewStateStore.applyMessage({ type: 'initState', state: saved.view });
    }
    const persistedRuntimePanelTab = saved?.ui?.runtimePanelTab;
    useViewStore.setState({
      runtimePanelTab: typeof persistedRuntimePanelTab === 'string' && isRuntimePanelTab(persistedRuntimePanelTab)
        ? persistedRuntimePanelTab
        : null,
    });
  } catch {
    // Ignore
  }
}

/* ─── Composer Preferences Helper (kept for RichComposer) ─── */

export function buildNextComposerPreferences(
  current: ComposerPreferences,
  patch: Partial<ComposerPreferences>,
): ComposerPreferences {
  return buildNextCoreComposerPreferences(current, patch);
}
