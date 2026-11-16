import Anser from 'anser';
import type { CSSProperties } from 'react';

const BASIC_COLOR = /^ansi-(bright-)?(black|red|green|yellow|blue|magenta|cyan|white)$/;
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

/** xterm's 256-colour palette entry `index` (16–255), as `rgb()`. */
export function ansiPaletteRgb(index: number): string | undefined {
  if (index >= 16 && index <= 231) {
    const cube = index - 16;
    const [r, g, b] = [Math.floor(cube / 36), Math.floor(cube / 6) % 6, cube % 6].map((level) => CUBE_LEVELS[level]);
    return `rgb(${r}, ${g}, ${b})`;
  }
  if (index >= 232 && index <= 255) {
    const gray = 8 + (index - 232) * 10;
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  return undefined;
}

/**
 * A colour from anser's class mode. The 16 basic colours follow the theme
 * (--ansi-* in globals.css, as the terminals use them); 256-colour and
 * truecolour output keep their exact values.
 */
export function ansiColor(className: string | null, truecolor: string | null): string | undefined {
  if (!className) return undefined;
  const basic = BASIC_COLOR.exec(className);
  if (basic) return `var(--ansi-${basic[1] ?? ''}${basic[2]})`;
  if (className === 'ansi-truecolor') return truecolor ? `rgb(${truecolor})` : undefined;
  const palette = /^ansi-palette-(\d+)$/.exec(className);
  return palette ? ansiPaletteRgb(Number(palette[1])) : undefined;
}

export type AnsiSpan = { content: string; style: CSSProperties };

/**
 * Text with ANSI escape codes, as styled runs coloured from the theme. anser
 * applies reverse video itself, with black and white standing in for colours
 * the output left unset.
 */
export function ansiSpans(text: string): AnsiSpan[] {
  return Anser.ansiToJson(text, { json: true, remove_empty: true, use_classes: true }).map((entry) => {
    const color = ansiColor(entry.fg, entry.fg_truecolor);
    const background = ansiColor(entry.bg, entry.bg_truecolor);
    const decorations = new Set(entry.decorations ?? (entry.decoration ? [entry.decoration] : []));
    const style: CSSProperties = {};
    if (color) style.color = color;
    if (background) style.backgroundColor = background;
    if (decorations.has('bold')) style.fontWeight = 'bold';
    if (decorations.has('dim')) style.opacity = 0.5;
    if (decorations.has('italic')) style.fontStyle = 'italic';
    if (decorations.has('hidden')) style.visibility = 'hidden';
    const lines = [decorations.has('underline') && 'underline', decorations.has('strikethrough') && 'line-through']
      .filter(Boolean).join(' ');
    if (lines) style.textDecorationLine = lines;
    return { content: entry.content, style };
  });
}
