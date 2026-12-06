import { useSyncExternalStore } from 'react';
import type { ThemeAppearance, ThemeColors } from './palettes';
import { themeColorToHex } from './palette';
import { getActiveTheme, subscribeToAppliedTheme } from './store';

/**
 * The theme an embedded HTML page (an inline HTML reply, an artifact, an MCP
 * app) wears, as T3 Code's htmlRenderTheme publishes it
 * (packages/shared/src/htmlRender.ts @ b5a226e4, MIT): the same variable
 * names and meanings, so a page or prompt written for T3's `html_render`
 * themes itself here unchanged. Colours are `#rrggbb` (alpha kept), which
 * every page can read without OKLCH support.
 */

export type HtmlRenderFonts = Readonly<{ sans: string; mono: string }>;

export type HtmlRenderTheme = Readonly<{
  appearance: ThemeAppearance;
  variables: Readonly<Record<string, string>>;
}>;

export const HTML_RENDER_DEFAULT_FONTS: HtmlRenderFonts = {
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  mono: '"SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
};

/** Success, info and the chart series keep their meaning in every theme. */
const FIXED_COLORS = {
  light: {
    success: '#10b981',
    successForeground: '#047857',
    info: '#3b82f6',
    infoForeground: '#1d4ed8',
    chart: ['#0d9488', '#d97706', '#9333ea', '#e11d48', '#65a30d'],
  },
  dark: {
    success: '#10b981',
    successForeground: '#34d399',
    info: '#3b82f6',
    infoForeground: '#60a5fa',
    chart: ['#2dd4bf', '#fbbf24', '#c084fc', '#fb7185', '#a3e635'],
  },
} as const;

/** Names follow the app's tokens, except `--accent`: the theme's brand colour, not a hover surface. */
export function htmlRenderTheme(
  colors: ThemeColors,
  appearance: ThemeAppearance,
  fonts: HtmlRenderFonts = HTML_RENDER_DEFAULT_FONTS,
): HtmlRenderTheme {
  const fixed = FIXED_COLORS[appearance];
  const c = (value: string) => themeColorToHex(value) ?? value;
  return {
    appearance,
    variables: {
      '--background': c(colors.canvas),
      '--foreground': c(colors.text),
      '--muted': c(colors.muted),
      '--muted-foreground': c(colors.mutedForeground),
      '--card': c(colors.surface),
      '--card-foreground': c(colors.text),
      '--popover': c(colors.surfaceOverlay),
      '--popover-foreground': c(colors.text),
      '--secondary': c(colors.secondary),
      '--secondary-foreground': c(colors.secondaryForeground),
      '--border': c(colors.border),
      '--input': c(colors.input),
      '--ring': c(colors.focus),
      '--primary': c(colors.messageAction),
      '--primary-foreground': c(colors.messageActionForeground),
      '--accent': c(colors.accent),
      '--accent-foreground': c(colors.accentForeground),
      '--accent-surface': c(colors.accentSurface),
      '--accent-surface-foreground': c(colors.accentSurfaceForeground),
      '--destructive': c(colors.error),
      '--destructive-foreground': c(colors.errorForeground),
      '--destructive-surface': c(colors.errorSurface),
      '--warning': c(colors.warning),
      '--warning-foreground': c(colors.warningForeground),
      '--warning-surface': c(colors.warningSurface),
      '--success': fixed.success,
      '--success-foreground': fixed.successForeground,
      '--info': fixed.info,
      '--info-foreground': fixed.infoForeground,
      '--code-background': c(colors.codeBackground),
      '--code-foreground': c(colors.codeForeground),
      '--chart-1': c(colors.accent),
      ...Object.fromEntries(fixed.chart.map((color, index) => [`--chart-${index + 2}`, color])),
      '--radius': '0.625rem',
      '--font-sans': fonts.sans,
      '--font-mono': fonts.mono,
    },
  };
}

/** T3's guide to the variables above, for a model writing a page. */
export const HTML_RENDER_THEME_GUIDE = [
  "Cairnly injects its active theme as CSS custom properties on :root, and they follow the user's theme and light/dark mode live:",
  '--background (page background, identical to the thread around the frame), --foreground, --muted, --muted-foreground,',
  '--card, --card-foreground, --popover, --popover-foreground, --secondary, --secondary-foreground, --border, --input, --ring,',
  '--primary, --primary-foreground (solid buttons), --accent, --accent-foreground (brand accent), --accent-surface, --accent-surface-foreground,',
  '--destructive, --destructive-foreground, --destructive-surface, --warning, --warning-foreground, --warning-surface,',
  '--success, --success-foreground, --info, --info-foreground, --code-background, --code-foreground,',
  '--chart-1 … --chart-6 (categorical series for charts), --radius, --font-sans, --font-mono.',
].join(' ');

/** `:root { … }` for a page's own stylesheet. */
export function htmlRenderThemeCss(theme: HtmlRenderTheme): string {
  const declarations = Object.entries(theme.variables)
    .map(([name, value]) => `${name}:${value.replace(/[;{}<>]/g, '')}`)
    .join(';');
  return `:root{color-scheme:${theme.appearance};${declarations}}`;
}

let snapshot: { key: string; theme: HtmlRenderTheme } | null = null;

function currentHtmlRenderTheme(): HtmlRenderTheme {
  const active = getActiveTheme();
  const key = JSON.stringify([active.appearance, active.colors]);
  if (snapshot?.key !== key) snapshot = { key, theme: htmlRenderTheme(active.colors, active.appearance) };
  return snapshot.theme;
}

/** The theme on screen as embedded pages read it; one object until it changes. */
export function useHtmlRenderTheme(): HtmlRenderTheme {
  return useSyncExternalStore(subscribeToAppliedTheme, currentHtmlRenderTheme, currentHtmlRenderTheme);
}

export { currentHtmlRenderTheme as getHtmlRenderTheme };
