/**
 * Defaults store — user-level preferences that seed new chats.
 *
 * Data ownership lives in the renderer preferences Zustand store. This module
 * preserves the small API used by Settings and NewChatPage.
 */

import type { ComposerPreferences } from 'cairnly-runtime-bindings/types';
import {
  DEFAULT_DEFAULTS,
  useRendererPreferencesStore,
  type DesktopDefaults,
} from '@/state/preferences-store';
import { composerModeFromDefault } from './permission-mode';

export { DEFAULT_DEFAULTS };
export type { DesktopDefaults };

export const defaultsManager = {
  get(): DesktopDefaults {
    return useRendererPreferencesStore.getState().defaults;
  },
  patch(next: Partial<DesktopDefaults>): void {
    useRendererPreferencesStore.getState().patchDefaults(next);
  },
  reset(): void {
    useRendererPreferencesStore.getState().resetDefaults();
  },
};

export function useDefaults(): DesktopDefaults {
  return useRendererPreferencesStore((s) => s.defaults);
}

/** The composer preferences a new chat starts with. */
export function newChatComposerPreferences(defaults: DesktopDefaults): ComposerPreferences {
  return {
    ...composerModeFromDefault(defaults.mode),
    llm_id: defaults.llmId,
    incognito: false,
    extra_tool_server_ids: [],
    disabled_mcp_server_ids: [],
  };
}
