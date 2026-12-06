import type { ComposerPreferences } from 'cairnly-runtime-bindings';

/** Translate the saved UI choice into Runtime composer preferences.
 *
 * Unset is "Approve for me": it means the user has never chosen, and that is
 * the product default. An *unrecognized* value is deliberately not the same
 * thing -- a malformed or future preference falls back to Ask Permission
 * rather than silently starting to auto-approve. `composer.py` takes the same
 * line on the Runtime side (`raw.get("auto_mode") is True`), and the two have
 * to agree or the posture shown is not the posture in force.
 */
export function composerModeFromDefault(value: string | null) {
  if (value == null) return { mode: 'edit', auto_mode: true };
  return {
    mode: value === 'plan' || value === 'dangerous-edit' ? value : 'edit',
    auto_mode: value === 'auto',
  };
}

/** Seed unconfigured Pet chats, preserving every explicit per-chat choice. */
export function petComposerPreferences(
  preferences: ComposerPreferences,
  defaults: { mode: string | null; llmId: string | null },
): ComposerPreferences {
  return {
    ...preferences,
    ...(preferences.mode == null ? composerModeFromDefault(defaults.mode) : {}),
    llm_id: preferences.llm_id ?? defaults.llmId,
  };
}
