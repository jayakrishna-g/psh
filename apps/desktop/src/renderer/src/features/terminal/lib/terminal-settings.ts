/**
 * Terminal settings facade.
 *
 * Data ownership lives in the renderer preferences Zustand store. Terminal
 * sessions use this facade from imperative xterm setup code.
 */

import {
  DEFAULT_TERMINAL_SETTINGS,
  useRendererPreferencesStore,
  type TerminalCursorStyle,
  type TerminalSettings,
} from '@/state/preferences-store';

export { DEFAULT_TERMINAL_SETTINGS };
export type { TerminalCursorStyle, TerminalSettings };

export const terminalSettingsManager = {
  subscribe(cb: () => void): () => void {
    let prev = useRendererPreferencesStore.getState().terminal;
    return useRendererPreferencesStore.subscribe((state) => {
      if (state.terminal === prev) return;
      prev = state.terminal;
      cb();
    });
  },
  get(): TerminalSettings {
    return useRendererPreferencesStore.getState().terminal;
  },
  patch(next: Partial<TerminalSettings>): void {
    useRendererPreferencesStore.getState().patchTerminal(next);
  },
  reset(): void {
    useRendererPreferencesStore.getState().resetTerminal();
  },
};

export function useTerminalSettings(): TerminalSettings {
  return useRendererPreferencesStore((s) => s.terminal);
}
