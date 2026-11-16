/**
 * Light syntax colours that read on every light code surface: T3 Code's
 * readableSyntaxTheme.ts (new design), applied to the Shiki-format Pierre
 * theme that chat code blocks and diffs both use here. pierre-light's
 * faintest colours (yellow, cyan, orange, green) sit near 2:1 on white; each
 * is darkened, keeping its hue, until it reaches 4.5:1 on the darkest light
 * code surface, a changed word on a deleted line.
 *
 * Portions copyright (c) 2026 T3 Tools Inc., used under the MIT License
 * (https://github.com/pingdotgg/t3code/blob/main/LICENSE).
 */

const MIN_CONTRAST = 4.5;
// The darkest light code surface is a changed word on a deleted line (#f8d3d4, luminance
// 0.71), rounded down for margin.
const DARKEST_SURFACE_LUMINANCE = 0.69;

function channelLuminance(channel: number): number {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function contrastOnLightCode(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map(channelLuminance) as [number, number, number];
  return (DARKEST_SURFACE_LUMINANCE + 0.05) / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

/** Darkens a #rrggbb(aa) colour in steps that keep its hue until it reads on light code. */
export function readableOnLightCode(color: string, minContrast = MIN_CONTRAST): string {
  const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (!match) return color;
  let rgb = [0, 2, 4].map((start) => Number.parseInt(match[1]!.slice(start, start + 2), 16)) as [
    number,
    number,
    number,
  ];
  if (contrastOnLightCode(rgb) >= minContrast) return color;
  while (contrastOnLightCode(rgb) < minContrast) {
    rgb = rgb.map((channel) => Math.floor(channel * 0.96)) as [number, number, number];
  }
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, '0')).join('')}${match[2] ?? ''}`;
}

// Pairs that differ only in lightness would merge at one floor. The darker colour of each pair
// goes further, keeping pierre-light's order: numbers stay darker than operators, punctuation
// darker than comments, and decorators darker than property names.
const FURTHER_COLORS = new Set(['#1ca1c7', '#636363', '#1a85d4']);
const FURTHER_MIN_CONTRAST = 6;

/** The readable colour for a pierre-light syntax colour. */
export function readableSyntaxColor(color: string): string {
  return readableOnLightCode(
    color,
    FURTHER_COLORS.has(color.toLowerCase()) ? FURTHER_MIN_CONTRAST : MIN_CONTRAST,
  );
}

type TokenSettings = { foreground?: string } & Record<string, unknown>;
type ShikiTheme = {
  tokenColors?: ReadonlyArray<{ settings?: TokenSettings } & Record<string, unknown>>;
  semanticTokenColors?: Record<string, string | TokenSettings>;
} & Record<string, unknown>;

/**
 * A Shiki/VS Code light theme with every syntax colour made readable. The
 * workbench colours (backgrounds, the editor's own text) are left alone.
 */
export function withReadableLightSyntax<T extends object>(theme: T): T {
  const source = theme as ShikiTheme;
  const readable = (settings: TokenSettings | undefined) =>
    settings?.foreground ? { ...settings, foreground: readableSyntaxColor(settings.foreground) } : settings;
  return {
    ...source,
    tokenColors: source.tokenColors?.map((entry) => ({ ...entry, settings: readable(entry.settings) })),
    semanticTokenColors: source.semanticTokenColors
      && Object.fromEntries(
        Object.entries(source.semanticTokenColors).map(([token, style]) => [
          token,
          typeof style === 'string' ? readableSyntaxColor(style) : readable(style),
        ]),
      ),
  } as T;
}
