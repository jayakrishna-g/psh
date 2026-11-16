import type { ITheme } from '@xterm/xterm';
import { resolveThemeColors } from '@/lib/theme-colors';

export const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;
export type AnsiName = (typeof ANSI_NAMES)[number];

const brightKey = (name: AnsiName) => `bright${name[0]!.toUpperCase()}${name.slice(1)}` as const;

/**
 * Every terminal's colours from the app's tokens: T3 Code's terminal roles
 * (background, text, cursor, selection), the app's scrollbar, and the 16 ANSI
 * colours (--ansi-* in globals.css). Light mode and the user's colours reach
 * the shell as they reach the rest of the app; a colour that does not resolve
 * is left to xterm's default.
 */
export function buildTerminalTheme(): ITheme {
  const expressions: Record<string, string> = {
    background: 'var(--terminal-background)',
    foreground: 'var(--terminal-foreground)',
    cursor: 'var(--terminal-cursor)',
    selection: 'var(--terminal-selection-background)',
    scrollbar: 'var(--scrollbar-thumb)',
    scrollbarHover: 'var(--scrollbar-thumb-hover)',
  };
  for (const name of ANSI_NAMES) {
    expressions[name] = `var(--ansi-${name})`;
    expressions[brightKey(name)] = `var(--ansi-bright-${name})`;
  }
  // The selection is translucent (T3's 20–25% tint); xterm honours #rrggbbaa,
  // and an opaque one would hide the selected text.
  const colors = resolveThemeColors(expressions, { keepAlpha: ['selection'] });
  const theme: Record<string, string | undefined> = {
    background: colors.background,
    foreground: colors.foreground,
    cursor: colors.cursor ?? colors.foreground,
    cursorAccent: colors.background,
    selectionBackground: colors.selection,
    scrollbarSliderBackground: colors.scrollbar,
    scrollbarSliderHoverBackground: colors.scrollbarHover,
    scrollbarSliderActiveBackground: colors.scrollbarHover,
  };
  for (const name of ANSI_NAMES) {
    theme[name] = colors[name];
    theme[brightKey(name)] = colors[brightKey(name)];
  }
  return Object.fromEntries(Object.entries(theme).filter(([, value]) => value)) as ITheme;
}

/** The user's code font, as the rest of the app uses it. */
export function terminalFontFamily(): string {
  const fallback = "'JetBrains Mono Variable', 'SF Mono', 'Fira Code', monospace";
  return getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || fallback;
}

/**
 * Load the code font (regular and bold) at this size before xterm opens.
 *
 * xterm measures its cells once and caches the width. The code font is a
 * webfont loaded on first use: measured on its fallback (a wide CJK face
 * in the font stack), every cell stays too wide, letters spaced out, even
 * after fit(). A font that cannot load still leaves the fallback in use.
 */
export async function loadTerminalFont(family: string, size: number): Promise<void> {
  await Promise.all([
    document.fonts.load(`${size}px ${family}`),
    document.fonts.load(`bold ${size}px ${family}`),
  ]).catch(() => {});
}
