import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ColorPicker,
  ColorPickerEyeDropper,
  ColorPickerFormat,
  ColorPickerHue,
  ColorPickerSelection,
} from '../src/renderer/src/ui/color-picker.tsx';
import { hexToHsv } from '../src/renderer/src/lib/color-convert.ts';

const h = React.createElement;

function render(value: string, ...parts: React.ReactElement[]) {
  return renderToStaticMarkup(
    h(ColorPicker, { value, labels: { field: 'Theme color', hue: 'Hue', hex: 'Hex color' } }, ...parts),
  );
}

test('the field is a labelled slider that reads out saturation and brightness', () => {
  const html = render('#3366cc', h(ColorPickerSelection));
  assert.match(html, /role="slider"/);
  assert.match(html, /tabindex="0"/);
  assert.match(html, /aria-label="Theme color"/);
  assert.match(html, /aria-valuetext="Saturation 75%, brightness 80%"/);
  // The marker sits at the color: saturation across, brightness up.
  const [, left, top] = html.match(/left:([\d.]+)%;top:([\d.]+)%/) ?? [];
  assert.ok(Math.abs(Number(left) - 75) < 1e-9 && Math.abs(Number(top) - 20) < 1e-9, `${left}, ${top}`);
  // The field's hue is the color's own, at full strength.
  assert.match(html, /hsl\(220 100% 50%\)/);
});

test('the hue is a range input with a named thumb', () => {
  const html = render('#3366cc', h(ColorPickerHue));
  assert.match(html, /type="range"/);
  assert.match(html, /aria-label="Hue"/);
  assert.match(html, /max="359"/);
  assert.match(html, /aria-valuenow="220"/);
  // The thumb is placed once mounted, so the server markup carries no inline script.
  assert.doesNotMatch(html, /<script/);
});

test('the hex reads in capitals behind a # and can be edited', () => {
  const html = render('#3366cc', h(ColorPickerFormat, { id: 'theme-hex' }));
  assert.match(html, /id="theme-hex"/);
  assert.match(html, /value="3366CC"/);
  assert.match(html, /aria-label="Hex color"/);
  assert.doesNotMatch(html, /readOnly|readonly/);
});

test('the eyedropper shows only where the browser offers one', () => {
  const scope = globalThis as { EyeDropper?: unknown };
  assert.equal(scope.EyeDropper, undefined);
  assert.doesNotMatch(render('#3366cc', h(ColorPickerEyeDropper)), /<button/);
  scope.EyeDropper = class {
    open() {
      return Promise.resolve({ sRGBHex: '#000000' });
    }
  };
  try {
    const html = render('#3366cc', h(ColorPickerEyeDropper));
    assert.match(html, /<button/);
    assert.match(html, /aria-label="Pick a color from the screen"/);
  } finally {
    delete scope.EyeDropper;
  }
});

test('colors a pick may not take are shaded in the field, and nothing else is', () => {
  // Only bright colors allowed: the field shades everything below their edge.
  const bright = (hex: string) => hexToHsv(hex).v >= 60;
  const html = renderToStaticMarkup(h(ColorPicker, { value: '#f4dce6', isAllowed: bright }, h(ColorPickerSelection)));
  assert.match(html, /data-shaded-colors/);
  assert.match(html, /<path d="M0 100 L100 100 L100 40(\.\d+)? [^"]* L0 40(\.\d+)? Z"/);
  // With every color allowed, or no rule at all, there is no shading.
  assert.doesNotMatch(renderToStaticMarkup(h(ColorPicker, { value: '#f4dce6', isAllowed: () => true }, h(ColorPickerSelection))), /data-shaded-colors/);
  assert.doesNotMatch(render('#f4dce6', h(ColorPickerSelection)), /data-shaded-colors/);
});

test('the parts need their picker', () => {
  assert.throws(() => renderToStaticMarkup(h(ColorPickerSelection)), /within a ColorPicker/);
});
