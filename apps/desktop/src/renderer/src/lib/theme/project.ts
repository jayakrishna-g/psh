import { THEME_COLOR_ROLES, type ThemeColorRole, type ThemeColors } from './palettes';
import { getThemeColorVariable, opaqueThemeColorHex, readableThemeColorOn } from './palette';

/**
 * What a theme sets on the document root, as T3 Code's applyThemePalette and
 * applyAppearanceContrast do: every role whole as `--app-theme-<role>`, and
 * the contrast slider split into `--appearance-contrast-*`. theme.css maps
 * the roles onto the semantic tokens and applies the contrast.
 */

export const MIN_APPEARANCE_CONTRAST = 50;
export const MAX_APPEARANCE_CONTRAST = 200;
export const DEFAULT_APPEARANCE_CONTRAST = 100;

export function clampAppearanceContrast(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return DEFAULT_APPEARANCE_CONTRAST;
  return Math.min(MAX_APPEARANCE_CONTRAST, Math.max(MIN_APPEARANCE_CONTRAST, Math.round(number)));
}

/** T3's appearanceContrast.ts: one slider value as the three CSS variables. */
export function appearanceContrastVariables(contrast: number): Record<string, string> {
  const value = clampAppearanceContrast(contrast);
  const boost = Math.max(value - 100, 0);
  return {
    '--appearance-contrast-base': `${Math.min(value, 100)}%`,
    '--appearance-contrast-boost': `${boost}%`,
    '--appearance-contrast-border-boost': `${boost / 4}%`,
  };
}

/**
 * The least a border may stand apart from the surface it is drawn on. Many VS
 * Code themes give their pane borders the editor's own background (VS Code
 * leans on contrast and shadows instead); ours outline every card, control
 * and panel, so a border that matches its surface would leave none. 1.12 sits
 * just under T3's own borders (about 1.13 on dark, 1.24 on light).
 */
export const MIN_BORDER_CONTRAST = 1.12;

const BORDER_SURFACES: ReadonlyArray<readonly [border: ThemeColorRole, surface: ThemeColorRole]> = [
  ['border', 'canvas'],
  ['sidebarBorder', 'sidebar'],
  ['toolbarBorder', 'toolbar'],
];

/**
 * Every role of a palette under T3's variable names, each border lifted just
 * far enough off its surface to show (an imported or hand-made theme's too,
 * whenever it was saved).
 */
export function themeRoleVariables(colors: ThemeColors): Record<string, string> {
  const shown: Record<ThemeColorRole, string> = { ...colors };
  for (const [border, surface] of BORDER_SURFACES) {
    // Measured as it shows over its surface, so a translucent border is judged
    // by what it adds; one that already shows keeps its own value and alpha.
    const seen = opaqueThemeColorHex(colors[border], colors[surface]) ?? colors[border];
    const lifted = readableThemeColorOn(seen, colors[surface], MIN_BORDER_CONTRAST);
    if (lifted !== seen) shown[border] = lifted;
  }
  return Object.fromEntries(THEME_COLOR_ROLES.map((role) => [getThemeColorVariable(role), shown[role]]));
}
