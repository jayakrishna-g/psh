import { BUILT_IN_THEMES, type ThemeAppearance, type ThemeColorRole, type ThemeColors, type ThemeDefinition } from './palettes';
import {
  createVividThemeColors,
  getCustomThemes,
  getStandardThemeColors,
  getThemeColorsForMode,
  installCustomTheme,
  isReservedThemeId,
  parseThemeFile,
  themeIdFromName,
  updateCustomTheme,
  updateThemeColorFamily,
} from './palette';

/**
 * What the theme editor edits, as T3 Code's ThemeEditorPanel groups it: role
 * families, each led by one role whose change re-derives the others with
 * T3's contrast solver (Basic), or every role on its own (Advanced). Labels
 * are i18n keys under `settings:theme_role_*` / `theme_group_*`.
 */
export type ThemeEditorFamily = Readonly<{ id: string; role: ThemeColorRole; roles: ReadonlyArray<ThemeColorRole> }>;
export type ThemeEditorGroup = Readonly<{ id: string; families: ReadonlyArray<ThemeEditorFamily> }>;

/** T3's THEME_EDITOR_ROLE_GROUPS, role for role. */
export const THEME_EDITOR_GROUPS: ReadonlyArray<ThemeEditorGroup> = [
  {
    id: 'foundation',
    families: [
      { id: 'background', role: 'canvas', roles: ['canvas', 'chrome', 'toolbar'] },
      { id: 'surface', role: 'surface', roles: ['surface'] },
      { id: 'raised_surface', role: 'surfaceRaised', roles: ['surfaceRaised'] },
      { id: 'overlay', role: 'surfaceOverlay', roles: ['surfaceOverlay'] },
      { id: 'text', role: 'text', roles: ['text', 'toolbarForeground', 'toolbarControlForeground'] },
      {
        id: 'muted_text',
        role: 'mutedForeground',
        roles: ['textMuted', 'mutedForeground', 'placeholder', 'secondaryLabel', 'iconMuted', 'sidebarMutedForeground'],
      },
      { id: 'border', role: 'border', roles: ['border', 'toolbarBorder', 'sidebarBorder'] },
      { id: 'input', role: 'input', roles: ['input'] },
    ],
  },
  {
    id: 'brand',
    families: [
      { id: 'subtle_surface', role: 'secondary', roles: ['secondary', 'secondaryForeground', 'muted', 'toolbarControl'] },
      { id: 'highlight_surface', role: 'accentSurface', roles: ['accentSurface', 'accentSurfaceForeground', 'toolbarControlHover'] },
      {
        id: 'accent',
        role: 'accent',
        roles: ['accent', 'accentForeground', 'focus', 'update', 'updateForeground', 'updateSurface', 'terminalCursor'],
      },
      { id: 'action', role: 'messageAction', roles: ['messageAction', 'messageActionForeground', 'messageActionHover'] },
      { id: 'message_surface', role: 'messageSurface', roles: ['messageSurface', 'messageForeground'] },
      { id: 'code_surface', role: 'codeBackground', roles: ['codeBackground', 'codeForeground'] },
    ],
  },
  {
    id: 'search',
    families: [
      { id: 'search_matches', role: 'searchMatchBackground', roles: ['searchMatchBackground', 'searchMatchForeground'] },
      {
        id: 'current_match',
        role: 'searchMatchActiveBackground',
        roles: ['searchMatchActiveBackground', 'searchMatchActiveForeground'],
      },
    ],
  },
  {
    id: 'context',
    families: [
      { id: 'sidebar_background', role: 'sidebar', roles: ['sidebar', 'sidebarForeground'] },
      { id: 'sidebar_controls', role: 'sidebarControlSurface', roles: ['sidebarControlSurface'] },
      { id: 'sidebar_selection', role: 'sidebarRowSelected', roles: ['sidebarRowHover', 'sidebarRowActive', 'sidebarRowSelected'] },
      {
        id: 'terminal_background',
        role: 'terminalBackground',
        roles: ['terminalBackground', 'terminalForeground', 'terminalSelection', 'terminalScrollbar', 'terminalScrollbarHover'],
      },
    ],
  },
  {
    id: 'status',
    families: [
      { id: 'error', role: 'error', roles: ['error', 'errorForeground', 'errorSurface'] },
      { id: 'warning', role: 'warning', roles: ['warning', 'warningForeground', 'warningSurface'] },
    ],
  },
];

/** A theme being edited: both appearances, always, so the mode switch can show either. */
export type ThemeDraft = Readonly<{
  /** The installed theme this edits, or null for a new one. */
  editingId: string | null;
  label: string;
  /** The appearance the theme is filed under (its `colors`). */
  appearance: ThemeAppearance;
  colors: Readonly<Record<ThemeAppearance, ThemeColors>>;
  /** Which appearances the saved theme carries. */
  modes: Readonly<Record<ThemeAppearance, boolean>>;
}>;

/** A draft from an installed or built-in theme; a missing appearance starts from T3 Code's. */
export function draftFromTheme(theme: ThemeDefinition | null, options: { duplicate?: boolean; label?: string } = {}): ThemeDraft {
  const colorsFor = (appearance: ThemeAppearance) =>
    (theme && getThemeColorsForMode(theme, appearance)) ?? getStandardThemeColors(appearance);
  return {
    editingId: theme && !options.duplicate && !BUILT_IN_THEMES.some((builtIn) => builtIn.id === theme.id) ? theme.id : null,
    label: options.label ?? theme?.label ?? 'My theme',
    appearance: theme?.appearance ?? 'light',
    colors: { light: colorsFor('light'), dark: colorsFor('dark') },
    modes: {
      light: theme ? getThemeColorsForMode(theme, 'light') !== null : true,
      dark: theme ? getThemeColorsForMode(theme, 'dark') !== null : true,
    },
  };
}

/** Basic mode: the family's lead role, with its dependants re-derived as T3 does. */
export function setDraftFamily(draft: ThemeDraft, appearance: ThemeAppearance, role: ThemeColorRole, value: string): ThemeDraft {
  return {
    ...draft,
    colors: { ...draft.colors, [appearance]: updateThemeColorFamily(appearance, draft.colors[appearance], role, value) },
  };
}

/** Advanced mode: one role alone. */
export function setDraftRole(draft: ThemeDraft, appearance: ThemeAppearance, role: ThemeColorRole, value: string): ThemeDraft {
  return { ...draft, colors: { ...draft.colors, [appearance]: { ...draft.colors[appearance], [role]: value } } };
}

/** T3's two-colour generator: a whole appearance from a background and an accent. */
export function generateDraftAppearance(
  draft: ThemeDraft,
  appearance: ThemeAppearance,
  background: string,
  accent: string,
): ThemeDraft {
  return {
    ...draft,
    colors: { ...draft.colors, [appearance]: createVividThemeColors(appearance, background, accent) },
  };
}

/** An id no installed or reserved theme holds: the name's slug, numbered if taken. */
export function uniqueThemeId(label: string, except: string | null = null): string {
  const taken = new Set([...BUILT_IN_THEMES, ...getCustomThemes()].map((theme) => theme.id));
  const base = themeIdFromName(label);
  for (let index = 1; ; index += 1) {
    const candidate = index === 1 ? base : `${base.slice(0, 44)}-${index}`;
    if (candidate === except || (!taken.has(candidate) && !isReservedThemeId(candidate))) return candidate;
  }
}

/** The definition a draft saves as. A theme keeps at least one appearance. */
export function themeFromDraft(draft: ThemeDraft): ThemeDefinition {
  const appearance: ThemeAppearance = draft.modes[draft.appearance] ? draft.appearance : draft.modes.light ? 'light' : 'dark';
  const other: ThemeAppearance = appearance === 'light' ? 'dark' : 'light';
  const label = draft.label.trim().slice(0, 48) || 'My theme';
  return {
    id: draft.editingId ?? uniqueThemeId(label),
    label,
    appearance,
    colors: draft.colors[appearance],
    ...(draft.modes[other] ? { variants: { [other]: draft.colors[other] } } : {}),
  };
}

/** Installs a draft, or updates the theme it edits. Throws when storage fails. */
export function saveThemeDraft(draft: ThemeDraft): ThemeDefinition {
  const theme = themeFromDraft(draft);
  return getCustomThemes().some((entry) => entry.id === theme.id) ? updateCustomTheme(theme) : installCustomTheme(theme);
}

/**
 * Installs a T3 theme file's text. One of the user's own themes with the same
 * id is replaced, as T3 Code does; a built-in's id is refused by the parser.
 */
export function installThemeFile(text: string): ThemeDefinition {
  const parsed = parseThemeFile(JSON.parse(text));
  return getCustomThemes().some((entry) => entry.id === parsed.id) ? updateCustomTheme(parsed) : installCustomTheme(parsed);
}

/** An error's message, for a toast. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
