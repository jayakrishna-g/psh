import { useRendererPreferencesStore, type MessageLayout } from '@/state/preferences-store';

/**
 * Whether each step of a chat's work leads with its glyph (a file, a
 * magnifier, a prompt). Off unless switched on under Appearance.
 */
export function useShowToolIcons(): boolean {
  return useRendererPreferencesStore((state) => state.transcript.showToolIcons);
}

/**
 * Whether the empty composer offers the user's likely next prompt after a
 * reply. On unless switched off under Customization.
 */
export function useSuggestNextPrompt(): boolean {
  return useRendererPreferencesStore((state) => state.transcript.suggestNextPrompt);
}

/**
 * Where the user's messages sit: on the right, opposite the assistant (the
 * default), or stacked in one column. Chosen under Appearance.
 */
export function useMessageLayout(): MessageLayout {
  return useRendererPreferencesStore((state) => state.transcript.messageLayout);
}
