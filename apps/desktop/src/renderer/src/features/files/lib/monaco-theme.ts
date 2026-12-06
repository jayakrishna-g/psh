import type * as Monaco from 'monaco-editor';
import pierreDark from '@pierre/theme/pierre-dark';
import pierreLight from '@pierre/theme/pierre-light';
import { cssColorToHex, observeThemeChanges, resolveThemeColors } from '@/lib/theme-colors';
import { withReadableLightSyntax } from '@/lib/theme/readable-syntax';
import { monacoRulesFromTextMate } from './monaco-syntax';

const THEME = 'cairnly-editor';

export { cssColorToHex };

// Code is highlighted as in chat code blocks and diffs: Pierre, with light
// colours darkened to read on light code (readable-syntax.ts).
const DARK_RULES = monacoRulesFromTextMate(pierreDark);
const LIGHT_RULES = monacoRulesFromTextMate(withReadableLightSyntax(pierreLight));

const mix = (token: string, percent: number) => `color-mix(in srgb, var(${token}) ${percent}%, transparent)`;

// The editor's chrome in the app theme's own roles, so a theme (an imported
// VS Code one too) dresses the editor as it does the rest of the app.
const CHROME = {
  'editor.background': 'var(--background)',
  'editorGutter.background': 'var(--background)',
  'editor.foreground': 'var(--foreground)',
  'editorLineNumber.foreground': mix('--muted-foreground', 60),
  'editorLineNumber.activeForeground': 'var(--foreground)',
  'editorCursor.foreground': 'var(--primary)',
  'editor.lineHighlightBackground': 'var(--hover)',
  'editor.lineHighlightBorder': 'transparent',
  'editor.selectionBackground': mix('--primary', 24),
  'editor.inactiveSelectionBackground': mix('--primary', 14),
  'editor.selectionHighlightBackground': mix('--primary', 12),
  'editor.wordHighlightBackground': mix('--primary', 12),
  'editorBracketMatch.background': mix('--primary', 12),
  'editorBracketMatch.border': 'var(--border-strong)',
  'editorIndentGuide.background1': 'var(--border)',
  'editorIndentGuide.activeBackground1': 'var(--border-strong)',
  'editorWhitespace.foreground': 'var(--border-strong)',
  'editorWidget.background': 'var(--popover)',
  'editorWidget.foreground': 'var(--popover-foreground)',
  'editorWidget.border': 'var(--border)',
  'editorSuggestWidget.background': 'var(--popover)',
  'editorSuggestWidget.border': 'var(--border)',
  'editorSuggestWidget.selectedBackground': 'var(--accent)',
  'editorHoverWidget.background': 'var(--popover)',
  'editorHoverWidget.border': 'var(--border)',
  'input.background': 'var(--background)',
  'input.border': 'var(--input)',
  'input.foreground': 'var(--foreground)',
  focusBorder: 'var(--ring)',
  'scrollbarSlider.background': 'var(--scrollbar-thumb)',
  'scrollbarSlider.hoverBackground': 'var(--scrollbar-thumb-hover)',
  'scrollbarSlider.activeBackground': 'var(--scrollbar-thumb-hover)',
  'scrollbar.shadow': 'transparent',
} as const;

type ChromeKey = keyof typeof CHROME;

// Every chrome colour may be translucent: Monaco takes `#rrggbbaa`.
const CHROME_KEYS = Object.keys(CHROME) as ChromeKey[];

let appliedKey = '';

function applyTheme(monaco: typeof Monaco): void {
  const dark = document.documentElement.classList.contains('dark');
  const resolved = resolveThemeColors(CHROME, { keepAlpha: CHROME_KEYS });
  const colors: Record<string, string> = {};
  for (const name of CHROME_KEYS) {
    const value = resolved[name];
    if (value) colors[name] = value;
  }
  const key = `${dark}|${JSON.stringify(colors)}`;
  if (key === appliedKey) return;
  appliedKey = key;
  monaco.editor.defineTheme(THEME, {
    base: dark ? 'vs-dark' : 'vs',
    inherit: true,
    rules: dark ? DARK_RULES : LIGHT_RULES,
    colors,
  });
  monaco.editor.setTheme(THEME);
}

let installed = false;

/**
 * Monaco has one theme for every editor. It follows the app's light/dark mode
 * and theme colours from the document root rather than any editor's host:
 * a workbench tab in the background is detached from the document, and
 * reading its host there came back empty, which switched every editor light.
 */
export function installMonacoTheme(monaco: typeof Monaco): void {
  applyTheme(monaco);
  if (installed) return;
  installed = true;
  // Once a live colour preview settles: re-theming defines and applies a whole
  // Monaco theme (every editor redraws), too much for each frame of a drag.
  observeThemeChanges(() => applyTheme(monaco), { quietMs: 120 });
}
