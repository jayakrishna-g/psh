import 'culori/css';
import { converter, parse } from 'culori/fn';

const toRgb = converter('rgb');
const toHsl = converter('hsl');

const round = (value: number, places = 1) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

/**
 * A computed colour as shadcn's bare `H S% L%`, the form the hosted web
 * client's own `hsl(var(--token))` CSS completes. A translucent colour is
 * flattened over `backdrop` first. Undefined when it does not parse.
 */
export function hslComponents(value: string, backdrop?: string): string | undefined {
  const color = toRgb(parse(value.trim()));
  if (!color) return undefined;
  const alpha = color.alpha ?? 1;
  const under = backdrop ? toRgb(parse(backdrop.trim())) : undefined;
  const flat = alpha < 1 && under
    ? { mode: 'rgb' as const, r: under.r + (color.r - under.r) * alpha, g: under.g + (color.g - under.g) * alpha, b: under.b + (color.b - under.b) * alpha }
    : { ...color, alpha: undefined };
  const hsl = toHsl(flat);
  if (!hsl) return undefined;
  return `${round(hsl.h ?? 0, 0)} ${round((hsl.s ?? 0) * 100)}% ${round((hsl.l ?? 0) * 100)}%`;
}
