export const THINKING_LEVEL_LABEL_KEYS: Record<string, string> = {
  minimal: 'composer_thinking_minimal',
  low: 'composer_thinking_low',
  medium: 'composer_thinking_medium',
  high: 'composer_thinking_high',
  xhigh: 'composer_thinking_xhigh',
  max: 'composer_thinking_max',
};

export function defaultThinkingLevel(levels: readonly string[], configuredDefault?: string | null): string | null {
  if (configuredDefault && levels.includes(configuredDefault)) return configuredDefault;
  return levels.includes('max') ? 'max' : (levels[0] ?? null);
}

export function resolveEffectiveThinkingLevel(
  levels: readonly string[],
  selectedLevel: string | null,
  configuredDefault?: string | null,
): string | null {
  return selectedLevel != null && levels.includes(selectedLevel)
    ? selectedLevel
    : defaultThinkingLevel(levels, configuredDefault);
}

export const THINKING_LEVEL_DESCRIPTION_KEYS: Record<string, string> = {
  minimal: 'composer_thinking_minimal_description',
  low: 'composer_thinking_low_description',
  medium: 'composer_thinking_medium_description',
  high: 'composer_thinking_high_description',
  xhigh: 'composer_thinking_xhigh_description',
  max: 'composer_thinking_max_description',
};
