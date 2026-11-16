/**
 * The budget a new goal starts with (`/api/preferences/goal-mode`).
 *
 * Until now the bounds could only be set on the command that created the
 * goal (`/goal --rounds 40 --tokens 2M`), which means remembering the flags
 * every time, and a chat with no goal had nowhere to say what the next one
 * should allow. These are the defaults; the flags still win for one goal, and
 * Resume still takes its own token budget for a run that needs more than it
 * was given. The Runtime validates all three.
 */
export type GoalModePreferences = {
  max_rounds: number;
  max_tokens: number | null;
  checkin_minutes: number;
};

export const GOAL_MODE_PATH = '/api/preferences/goal-mode';

export const DEFAULT_GOAL_MODE: GoalModePreferences = {
  max_rounds: 24,
  max_tokens: null,
  checkin_minutes: 30,
};

const ROUND_CHOICES = [8, 12, 16, 24, 32, 48, 64, 100];
const TOKEN_CHOICES = [200_000, 500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000];
const CHECKIN_CHOICES = [5, 10, 15, 30, 60, 120];

/** The presets, plus the saved value when it is not one of them. */
function withCurrent(presets: readonly number[], current: number | null): number[] {
  return [...new Set(current == null ? presets : [...presets, current])].sort((a, b) => a - b);
}

export function roundChoices(current: number): number[] {
  return withCurrent(ROUND_CHOICES, current);
}

export function tokenChoices(current: number | null): number[] {
  return withCurrent(TOKEN_CHOICES, current);
}

export function checkinChoices(current: number): number[] {
  return withCurrent(CHECKIN_CHOICES, current);
}

/** `2M`, `500k` — the same shorthand `/goal --tokens` accepts. */
export function formatTokenBudget(tokens: number): string {
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
  return String(tokens);
}
