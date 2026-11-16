import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hexToHsl,
  hexToHsv,
  hexToRgb,
  hsvToHex,
  normalizeHex,
  rgbToHex,
} from '../src/renderer/src/lib/color-convert.ts';

test('a hex is read in its short and long forms, with or without #', () => {
  assert.equal(normalizeHex('#ABC'), '#aabbcc');
  assert.equal(normalizeHex('abc'), '#aabbcc');
  assert.equal(normalizeHex('#A1B2C3'), '#a1b2c3');
  assert.equal(normalizeHex(' a1b2c3 '), '#a1b2c3');
  for (const invalid of ['', '#', '#abcd', 'ggg', '#12345', '#1234567', 'rgb(0,0,0)']) {
    assert.equal(normalizeHex(invalid), null, invalid);
  }
});

test('channels convert both ways and stay in range', () => {
  assert.deepEqual(hexToRgb('#ff8000'), [255, 128, 0]);
  assert.deepEqual(hexToRgb('not a color'), [0, 0, 0]);
  assert.equal(rgbToHex(255, 128, 0), '#ff8000');
  assert.equal(rgbToHex(255.4, -3, 300), '#ff00ff');
});

test('HSV reads primaries, greys, black and white', () => {
  assert.deepEqual(hexToHsv('#ff0000'), { h: 0, s: 100, v: 100 });
  assert.deepEqual(hexToHsv('#00ff00'), { h: 120, s: 100, v: 100 });
  assert.deepEqual(hexToHsv('#0000ff'), { h: 240, s: 100, v: 100 });
  assert.deepEqual(hexToHsv('#000000'), { h: 0, s: 0, v: 0 });
  assert.deepEqual(hexToHsv('#ffffff'), { h: 0, s: 0, v: 100 });
  const grey = hexToHsv('#808080');
  assert.equal(grey.s, 0);
  assert.ok(Math.abs(grey.v - 50.2) < 0.01);
});

test('every color survives the trip through HSV unchanged', () => {
  const levels = Array.from({ length: 18 }, (_, index) => Math.min(255, index * 15));
  for (const red of levels) {
    for (const green of levels) {
      for (const blue of levels) {
        const hex = rgbToHex(red, green, blue);
        assert.equal(hsvToHex(hexToHsv(hex)), hex);
      }
    }
  }
});

test('hue wraps around the circle and out-of-range values clamp', () => {
  assert.equal(hsvToHex({ h: 360, s: 100, v: 100 }), '#ff0000');
  assert.equal(hsvToHex({ h: -120, s: 100, v: 100 }), '#0000ff');
  assert.equal(hsvToHex({ h: 60, s: 150, v: -5 }), '#000000');
  assert.equal(hsvToHex({ h: 200, s: 0, v: 100 }), '#ffffff');
});

test('HSL is rounded for display', () => {
  assert.deepEqual(hexToHsl('#ff8000'), [30, 100, 50]);
  assert.deepEqual(hexToHsl('#808080'), [0, 0, 50]);
  assert.deepEqual(hexToHsl('#ffffff'), [0, 0, 100]);
  assert.deepEqual(hexToHsl('#1e3a5f'), [214, 52, 25]);
});
