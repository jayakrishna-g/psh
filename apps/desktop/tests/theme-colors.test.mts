import assert from 'node:assert/strict';
import test from 'node:test';

import { ansiColor, ansiPaletteRgb, ansiSpans } from '../src/renderer/src/features/terminal/lib/ansi-style.ts';
import { cssColorToHex, withAlpha } from '../src/renderer/src/lib/theme-colors.ts';

// Renderers that take colour strings (xterm, Monaco, Mermaid) are handed the
// theme's tokens as #rrggbb; command output in chat is coloured through the
// same --ansi-* tokens the terminals use.

test('computed colours become hex, whichever space they were mixed in', () => {
  assert.equal(cssColorToHex('rgb(255, 0, 128)'), '#ff0080');
  assert.equal(cssColorToHex('rgba(1, 2, 3, 0.5)'), '#010203');
  // Tokens mixed in OKLCH are read back through color-mix(in srgb, …).
  assert.equal(cssColorToHex('color(srgb 1 0.5 0)'), '#ff8000');
  assert.equal(cssColorToHex('color(srgb 0.2 0.4 0.6 / 0.5)'), '#336699');
  assert.equal(cssColorToHex('transparent'), undefined);
});

test('a wide-gamut colour is brought into sRGB, not misread', () => {
  // oklch(0.7 0.3 160) mixed into sRGB: a negative red and a green above 1.
  const green = cssColorToHex('color(srgb -0.6 0.79 0.41)')!;
  assert.match(green, /^#[0-9a-f]{6}$/);
  assert.ok(parseInt(green.slice(3, 5), 16) > 0x99, `${green} stays a light green`);
  const blue = cssColorToHex('color(srgb 0.3 0.6 1.1 / 0.5)', true)!;
  assert.match(blue, /^#[0-9a-f]{8}$/);
  assert.equal(blue.slice(7), '80', 'alpha survives');
  assert.equal(cssColorToHex('color(srgb 1e-3 0.5 1)'), '#0080ff');
});

test('translucent colours carry their alpha as a fourth byte', () => {
  assert.equal(withAlpha('#ff0080', 0.28), '#ff008047');
  assert.equal(withAlpha('#000000', 2), '#000000ff');
  assert.equal(withAlpha(undefined, 0.5), undefined);
});

test('the 16 basic colours follow the theme tokens', () => {
  assert.deepEqual(ansiSpans('\x1b[31mred\x1b[0m plain'), [
    { content: 'red', style: { color: 'var(--ansi-red)' } },
    { content: ' plain', style: {} },
  ]);
  assert.deepEqual(ansiSpans('\x1b[1;92mok\x1b[0m'), [
    { content: 'ok', style: { color: 'var(--ansi-bright-green)', fontWeight: 'bold' } },
  ]);
  assert.deepEqual(ansiSpans('\x1b[44mx\x1b[0m'), [
    { content: 'x', style: { backgroundColor: 'var(--ansi-blue)' } },
  ]);
  // The low end of the 256-colour palette is the basic 16.
  assert.deepEqual(ansiSpans('\x1b[38;5;1mx\x1b[0m'), [
    { content: 'x', style: { color: 'var(--ansi-red)' } },
  ]);
});

test('256-colour and truecolour output keep their exact values', () => {
  assert.equal(ansiPaletteRgb(16), 'rgb(0, 0, 0)');
  assert.equal(ansiPaletteRgb(196), 'rgb(255, 0, 0)');
  assert.equal(ansiPaletteRgb(231), 'rgb(255, 255, 255)');
  assert.equal(ansiPaletteRgb(232), 'rgb(8, 8, 8)');
  assert.equal(ansiPaletteRgb(255), 'rgb(238, 238, 238)');
  assert.equal(ansiPaletteRgb(15), undefined);
  assert.deepEqual(ansiSpans('\x1b[38;5;196mx\x1b[0m'), [{ content: 'x', style: { color: 'rgb(255, 0, 0)' } }]);
  assert.deepEqual(ansiSpans('\x1b[38;2;10;20;30mx\x1b[0m'), [{ content: 'x', style: { color: 'rgb(10, 20, 30)' } }]);
  assert.equal(ansiColor(null, null), undefined);
});

test('reverse video swaps the colours, with black and white for unset ones', () => {
  assert.deepEqual(ansiSpans('\x1b[7mx\x1b[0m'), [
    { content: 'x', style: { color: 'var(--ansi-black)', backgroundColor: 'var(--ansi-white)' } },
  ]);
  assert.deepEqual(ansiSpans('\x1b[7;31mx\x1b[0m'), [
    { content: 'x', style: { color: 'var(--ansi-black)', backgroundColor: 'var(--ansi-red)' } },
  ]);
});

test('text decorations combine', () => {
  assert.deepEqual(ansiSpans('\x1b[4;9mx\x1b[0m'), [
    { content: 'x', style: { textDecorationLine: 'underline line-through' } },
  ]);
  assert.deepEqual(ansiSpans('\x1b[2;3;8mx\x1b[0m'), [
    { content: 'x', style: { opacity: 0.5, fontStyle: 'italic', visibility: 'hidden' } },
  ]);
});

test('a translucent colour keeps its alpha when the renderer asks for it', () => {
  // xterm draws the selection over the text, so T3's 25% tint must stay a tint.
  assert.equal(cssColorToHex('color(srgb 0.705882 0.796078 1 / 0.25)', true), '#b4cbff40');
  assert.equal(cssColorToHex('rgba(37, 63, 99, 0.2)', true), '#253f6333');
  assert.equal(cssColorToHex('rgb(37, 63, 99)', true), '#253f63', 'opaque stays six digits');
  assert.equal(cssColorToHex('color(srgb 0.705882 0.796078 1 / 0.25)'), '#b4cbff', 'without the flag, alpha is dropped as before');
});
