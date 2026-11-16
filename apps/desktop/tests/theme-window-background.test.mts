import assert from 'node:assert/strict';
import test from 'node:test';

// Just enough of a renderer window for applyTheme.
const storage = new Map<string, string>();
const style = new Map<string, string>();
const nativeThemes: unknown[] = [];
const electronAPI: { windowKind: string; setWindowTheme: (state: unknown) => void } = {
  windowKind: 'main',
  setWindowTheme: (state) => nativeThemes.push(state),
};
const root = {
  style: {
    setProperty: (name: string, value: string) => style.set(name, value),
    removeProperty: (name: string) => style.delete(name),
  },
  classList: { add() {}, remove() {}, toggle() {}, contains: () => true },
  dataset: {} as Record<string, string>,
  offsetHeight: 0,
};
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
  document: { documentElement: root },
  window: Object.assign(globalThis, {
    electronAPI,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    dispatchEvent: () => true,
    addEventListener() {},
  }),
  requestAnimationFrame: (callback: () => void) => { callback(); return 0; },
});

const { applyTheme, THEME_BOOT_CACHE_STORAGE_KEY } = await import('../src/renderer/src/lib/theme/store.ts');

test('the Pet window leaves its root transparent, while other windows paint the theme', () => {
  electronAPI.windowKind = 'main';
  applyTheme({ force: true });
  const background = style.get('background-color');
  assert.match(background ?? '', /^#[0-9a-f]{6}$/i);

  electronAPI.windowKind = 'pet';
  applyTheme({ force: true });
  assert.equal(style.has('background-color'), false);
  // The boot cache still carries the colour for opaque windows.
  assert.equal(JSON.parse(storage.get(THEME_BOOT_CACHE_STORAGE_KEY) ?? 'null')?.background, background);
});
