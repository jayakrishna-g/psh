import type { TFunction } from 'i18next';
import { BUILT_IN_THEMES, type ThemeDefinition } from '@/lib/theme/palettes';

/**
 * A theme's name as the app shows it: built-ins under this app's names for
 * them (T3 Code's palette is "Cairnly", T3 Chat "Orchid"), the user's own as named.
 */
export function themeLabel(t: TFunction, theme: ThemeDefinition | null): string {
  if (theme === null) return t('settings:theme_builtin_t3-code');
  return BUILT_IN_THEMES.some((builtIn) => builtIn.id === theme.id) ? t(`settings:theme_builtin_${theme.id}`) : theme.label;
}
