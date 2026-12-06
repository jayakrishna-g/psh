import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CJK_FONTS,
  MONO_FALLBACK,
  MONO_FONTS,
  SANS_FALLBACK,
  SANS_FONTS,
  fontStack,
  getSavedFontPrefs,
} from '../src/renderer/src/lib/fonts.ts';

function installLocalStorage(initial: Record<string, string>) {
  const values = new Map(Object.entries(initial));
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem(key: string) {
        return values.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        values.set(key, value);
      },
    },
  });
  return values;
}

test('legacy interface defaults migrate existing users to Geist', () => {
  const storage = installLocalStorage({
    'cairnly-desktop-font-sans': 'plus-jakarta-sans',
    'cairnly-desktop-font-mono': 'geist-mono',
  });

  assert.deepEqual(getSavedFontPrefs(), {
    sansFont: 'geist',
    monoFont: 'geist-mono',
    cjkFont: 'system-cjk',
  });
  assert.equal(storage.get('cairnly-desktop-font-sans'), 'geist');
});

test('legacy code default migrates existing users to Geist Mono', () => {
  const storage = installLocalStorage({
    'cairnly-desktop-font-sans': 'inter',
    'cairnly-desktop-font-mono': 'jetbrains-mono',
  });

  assert.deepEqual(getSavedFontPrefs(), {
    sansFont: 'geist',
    monoFont: 'geist-mono',
    cjkFont: 'system-cjk',
  });
  assert.equal(storage.get('cairnly-desktop-font-mono'), 'geist-mono');
});

test('non-legacy font choices remain unchanged', () => {
  const storage = installLocalStorage({
    'cairnly-desktop-font-sans': 'geist',
  });

  assert.equal(getSavedFontPrefs().sansFont, 'geist');
  assert.equal(storage.get('cairnly-desktop-font-sans'), 'geist');
});

test('the move off earlier defaults runs once, so every later choice sticks', () => {
  const storage = installLocalStorage({ 'cairnly-desktop-font-sans': 'plus-jakarta-sans' });
  assert.equal(getSavedFontPrefs().sansFont, 'geist');
  // The user picks Plus Jakarta Sans (or JetBrains Mono) on purpose afterwards.
  storage.set('cairnly-desktop-font-sans', 'plus-jakarta-sans');
  storage.set('cairnly-desktop-font-mono', 'jetbrains-mono');
  assert.deepEqual(getSavedFontPrefs(), {
    sansFont: 'plus-jakarta-sans',
    monoFont: 'jetbrains-mono',
    cjkFont: 'system-cjk',
  });
});

test('the Chinese font sits between the Latin font and the generic fallbacks', () => {
  const geist = SANS_FONTS.find((font) => font.name === 'geist')!;
  const wenkai = CJK_FONTS.find((font) => font.name === 'lxgw-wenkai')!;
  assert.equal(
    fontStack(geist, wenkai, SANS_FALLBACK),
    "'Geist Variable', 'LXGW WenKai', 'PingFang SC', 'Microsoft YaHei', system-ui, ui-sans-serif, sans-serif",
  );
  // An option carrying a generic family would shadow the Chinese font: system
  // fonts include Han glyphs, and the browser would never reach the choice.
  for (const option of [...SANS_FONTS, ...MONO_FONTS, ...CJK_FONTS]) {
    assert.doesNotMatch(option.value, /(^|, )(system-ui|sans-serif|serif|monospace)(,|$)/, option.name);
  }
  assert.match(MONO_FALLBACK, /monospace$/);
});
