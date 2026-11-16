/**
 * Theme colours as concrete values, for renderers that cannot read CSS
 * variables themselves: xterm, Monaco and Mermaid take colour strings, and
 * Mermaid also derives shades from them. Tokens are resolved where the app
 * renders them, on an element that never leaves the document.
 */

import { formatHex, modeOklch, modeRgb, toGamut, useMode as registerColorMode } from 'culori/fn';

registerColorMode(modeRgb);
registerColorMode(modeOklch);

// A wide-gamut token (oklch(0.7 0.3 160)) mixes into sRGB with channels below
// 0 or above 1; it is brought into gamut keeping its lightness and hue.
const intoSrgb = toGamut('rgb', 'oklch');

const NUMBER = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?`;
const SRGB = new RegExp(String.raw`^color\(srgb\s+(${NUMBER})\s+(${NUMBER})\s+(${NUMBER})(?:\s*\/\s*(${NUMBER}))?`, 'i');

/**
 * `#rrggbb` for a computed colour: `rgb()`/`rgba()`, or `color(srgb …)` in
 * 0–1. With `keepAlpha`, a translucent colour comes back as `#rrggbbaa`.
 */
export function cssColorToHex(value: string, keepAlpha = false): string | undefined {
  const srgb = value.match(SRGB);
  const numbers = value.match(new RegExp(NUMBER, 'gi')) ?? [];
  const channels = srgb
    ? srgb.slice(1, 4).map(Number)
    : numbers.slice(0, 3).map((part) => Number(part.replace('%', '')) / 255);
  if (channels.length !== 3 || channels.some((part) => !Number.isFinite(part))) return undefined;
  const [r, g, b] = channels;
  const inGamut = channels.every((part) => part >= 0 && part <= 1);
  const hex = formatHex(inGamut ? { mode: 'rgb', r, g, b } : intoSrgb({ mode: 'rgb', r, g, b }));
  if (!keepAlpha) return hex;
  const rawAlpha = srgb ? srgb[4] : numbers[3];
  if (rawAlpha === undefined) return hex;
  const alpha = rawAlpha.endsWith('%') ? Number(rawAlpha.slice(0, -1)) / 100 : Number(rawAlpha);
  return alpha >= 1 ? hex : withAlpha(hex, alpha);
}

let probe: HTMLElement | null = null;

function themeProbe(): HTMLElement {
  if (!probe?.isConnected) {
    probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:fixed;width:0;height:0;visibility:hidden;pointer-events:none';
    document.body.appendChild(probe);
  }
  return probe;
}

/**
 * Each CSS colour expression (`var(--primary)`, `var(--ansi-red)`) as
 * `#rrggbb`, or undefined when it does not resolve. Mixing into sRGB first
 * makes tokens defined in other spaces (OKLCH mixes) serialise as sRGB.
 */
export function resolveThemeColors<K extends string>(
  expressions: Readonly<Record<K, string>>,
  /** Keys whose translucency the renderer honours, returned as `#rrggbbaa`. */
  options: { keepAlpha?: readonly NoInfer<K>[] } = {},
): Record<K, string | undefined> {
  const element = themeProbe();
  const resolved = {} as Record<K, string | undefined>;
  for (const key of Object.keys(expressions) as K[]) {
    element.style.color = '';
    element.style.color = `color-mix(in srgb, ${expressions[key]} 100%, transparent)`;
    resolved[key] = element.style.color
      ? cssColorToHex(getComputedStyle(element).color, options.keepAlpha?.includes(key) ?? false)
      : undefined;
  }
  return resolved;
}

/** `#rrggbb` with an alpha channel, for renderers that take translucent colours. */
export function withAlpha(hex: string | undefined, alpha: number): string | undefined {
  if (!hex) return undefined;
  const channel = Math.round(Math.min(1, Math.max(0, alpha)) * 255).toString(16).padStart(2, '0');
  return `${hex}${channel}`;
}

/**
 * Call `onChange` after the theme changes: the mode lands on the root's class
 * and the appearance on its style. A live colour preview rewrites that style
 * on every pointer move, so changes are coalesced: once a frame by default, or
 * after `quietMs` without changes for renderers that are costly to redraw.
 */
export function observeThemeChanges(onChange: () => void, options: { quietMs?: number } = {}): () => void {
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    frame = 0;
    timer = undefined;
    onChange();
  };
  const observer = new MutationObserver(() => {
    if (options.quietMs !== undefined) {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(run, options.quietMs);
    } else if (!frame) {
      frame = requestAnimationFrame(run);
    }
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
  return () => {
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    if (timer !== undefined) clearTimeout(timer);
  };
}
