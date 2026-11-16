/**
 * When a Runtime compacts a chat's history (`/api/preferences/context-compaction`):
 * at a share of the model's context window, or at a token count when that
 * comes first. The Runtime validates both; these are the choices Settings offers.
 */
export type ContextCompactionPreferences = {
  threshold_percent: number;
  threshold_tokens: number | null;
};

export const CONTEXT_COMPACTION_PATH = '/api/preferences/context-compaction';

export const DEFAULT_CONTEXT_COMPACTION: ContextCompactionPreferences = {
  threshold_percent: 85,
  threshold_tokens: null,
};

const PERCENT_CHOICES = [50, 60, 70, 75, 80, 85, 90, 95];
const TOKEN_CHOICES = [64_000, 128_000, 200_000, 256_000, 400_000, 500_000];

/** The presets, plus the saved value when it is not one of them (set elsewhere). */
function withCurrent(presets: readonly number[], current: number | null): number[] {
  return [...new Set(current == null ? presets : [...presets, current])].sort((a, b) => a - b);
}

export function percentChoices(current: number): number[] {
  return withCurrent(PERCENT_CHOICES, current);
}

export function tokenChoices(current: number | null): number[] {
  return withCurrent(TOKEN_CHOICES, current);
}
