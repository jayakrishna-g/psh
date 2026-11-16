import assert from 'node:assert/strict';
import test from 'node:test';

// A window just big enough for the theme store: storage, the OS colour scheme,
// the root element it paints, and Electron's window-theme bridge it reports to.
const entries = new Map<string, string>();
const storage = {
  getItem: (key: string) => entries.get(key) ?? null,
  setItem: (key: string, value: string) => void entries.set(key, String(value)),
  removeItem: (key: string) => void entries.delete(key),
};
const osDark = true;
const nativeCalls: Array<{ source: string; background?: string }> = [];
const classes = new Set<string>();
const root = {
  style: { setProperty() {}, removeProperty() {} },
  dataset: {} as Record<string, string>,
  classList: {
    add: (name: string) => void classes.add(name),
    remove: (name: string) => void classes.delete(name),
    toggle: (name: string, on?: boolean) => { if (on ?? !classes.has(name)) classes.add(name); else classes.delete(name); },
    contains: (name: string) => classes.has(name),
  },
  get offsetHeight() { return 0; },
};
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: root } });
Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (callback: () => void) => { callback(); return 0; } });
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
    matchMedia: (query: string) => ({ matches: query.includes('dark') ? osDark : false, addEventListener() {}, removeEventListener() {} }),
    electronAPI: { setWindowTheme: (state: { source: string; background?: string }) => void nativeCalls.push(state) },
  },
});

const store = await import('../src/renderer/src/lib/theme/store.ts');

test('choosing System after Dark unpins the native theme even when nothing repaints', () => {
  // A Space on Ocean, the OS dark, the app forced to Dark: Electron is pinned.
  store.setSpaceThemeOverride('ocean');
  store.setAppearanceMode('dark');
  assert.equal(nativeCalls.at(-1)?.source, 'dark');
  // System resolves to the very same dark palette, so nothing is repainted,
  // but the window must follow the OS again or later OS switches are lost.
  store.setAppearanceMode('system');
  assert.equal(nativeCalls.at(-1)?.source, 'system');
  // And back: choosing Dark pins it again.
  store.setAppearanceMode('dark');
  assert.equal(nativeCalls.at(-1)?.source, 'dark');
  store.setSpaceThemeOverride(null);
});

test('a translucent sidebar still reaches the window as an opaque background', async () => {
  const { BUILT_IN_THEMES } = await import('../src/renderer/src/lib/theme/palettes.ts');
  const { installCustomTheme } = await import('../src/renderer/src/lib/theme/palette.ts');
  const { parseWindowThemeState } = await import('../src/shared/window-theme.ts');
  const ocean = BUILT_IN_THEMES.find((theme) => theme.id === 'ocean')!;
  const glassy = (colors: typeof ocean.colors) => ({ ...colors, sidebar: 'oklch(0.3 0.05 240 / 0.5)' });
  installCustomTheme({
    ...ocean,
    id: 'glassy-ocean',
    label: 'Glassy ocean',
    colors: glassy(ocean.colors),
    variants: ocean.variants && Object.fromEntries(
      Object.entries(ocean.variants).map(([mode, variant]) => [mode, variant && { ...variant, ...('sidebar' in variant ? { sidebar: 'oklch(0.3 0.05 240 / 0.5)' } : {}) }]),
    ),
  } as typeof ocean);
  store.setSpaceThemeOverride('glassy-ocean');
  store.setAppearanceMode('dark');
  store.setAppearanceMode('system');
  const last = nativeCalls.at(-1)!;
  assert.equal(last.source, 'system');
  assert.match(last.background ?? '', /^#[0-9a-f]{6}$/);
  assert.ok(parseWindowThemeState(last), 'the main process accepts the update');
  store.setSpaceThemeOverride(null);
});

test('the mode toggle wins over a theme that has only the other mode', async () => {
  const { BUILT_IN_THEMES } = await import('../src/renderer/src/lib/theme/palettes.ts');
  const { installCustomTheme } = await import('../src/renderer/src/lib/theme/palette.ts');
  const ember = BUILT_IN_THEMES.find((theme) => theme.id === 'ember')!;
  installCustomTheme({ id: 'latte-only', label: 'Latte only', appearance: 'light', colors: ember.colors });
  // A light-only theme chosen whole, the toggle on Dark: the app is dark on
  // T3 Code's palette, and the window chrome is dark with it.
  store.setTheme('latte-only');
  store.setAppearanceMode('dark');
  assert.equal(classes.has('dark'), true);
  assert.equal(root.dataset.themeId, undefined);
  assert.equal(nativeCalls.at(-1)?.source, 'dark');
  // Light shows the theme; a dark choice made for the dark mode applies there.
  store.setAppearanceMode('light');
  assert.equal(root.dataset.themeId, 'latte-only');
  store.setThemeHalf('dark', 'grove');
  store.setAppearanceMode('dark');
  assert.equal(root.dataset.themeId, 'grove');
  store.setTheme('system');
});
