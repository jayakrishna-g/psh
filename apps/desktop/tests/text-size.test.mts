import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  },
});
const root = { style: { fontSize: '' } as Record<string, string>, dataset: {} as Record<string, string> };
Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: root } });

const fonts = await import('../src/renderer/src/lib/fonts.ts');

const json = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

test('interface text size is a px size from 12 to 20, 16 by default, scaling the root', () => {
  stored.clear();
  assert.deepEqual(fonts.INTERFACE_TEXT_SIZES, [12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.equal(fonts.getSavedTextSize(), 16);

  fonts.saveTextSize(18);
  assert.equal(root.style.fontSize, '18px');
  assert.equal(fonts.getSavedTextSize(), 18);
  fonts.saveTextSize(16);
  assert.equal(root.style.fontSize, '', 'the default leaves the stylesheet size');

  fonts.saveTextSize(40);
  assert.equal(fonts.getSavedTextSize(), 20, 'clamped to the range');
  stored.set('cairnly-desktop-text-size', 'nonsense');
  assert.equal(fonts.getSavedTextSize(), 16);
});

test('the earlier presets keep the size they meant', () => {
  for (const [preset, px] of [['compact', 15], ['default', 16], ['comfortable', 17]] as const) {
    stored.set('cairnly-desktop-text-size', preset);
    assert.equal(fonts.getSavedTextSize(), px, preset);
  }
  stored.set('cairnly-desktop-text-size', 'toString');
  assert.equal(fonts.getSavedTextSize(), 16, 'only the real presets');
});

test('font smoothing is on by default; off hands text back to the system', () => {
  stored.clear();
  assert.equal(fonts.getSavedFontSmoothing(), true);
  fonts.saveFontSmoothing(false);
  assert.equal(root.dataset.fontSmoothing, 'off');
  assert.equal(fonts.getSavedFontSmoothing(), false);
  assert.equal(fonts.isFontStorageKey('cairnly-desktop-font-smoothing'), true, 'other windows follow the change');
  fonts.saveFontSmoothing(true);
  assert.equal(root.dataset.fontSmoothing, undefined);
});

test('the size and smoothing labels exist in both languages, without the old presets', () => {
  for (const locale of ['en', 'zh-CN']) {
    const strings = json(`../../../packages/localization/renderer/${locale}/settings.json`);
    for (const key of ['text_size', 'text_size_desc', 'font_smoothing', 'font_smoothing_desc']) assert.ok(strings[key], `${locale} ${key}`);
    assert.match(strings.text_size_px, /\{\{size\}\}/);
    for (const key of ['text_size_compact', 'text_size_default', 'text_size_comfortable']) assert.equal(strings[key], undefined, `${locale} ${key}`);
  }
  assert.equal(json('../../../packages/localization/renderer/en/sidebar.json').inbox_done, 'Settled');
});
