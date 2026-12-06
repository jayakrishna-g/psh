import assert from 'node:assert/strict';
import test from 'node:test';

// One localStorage for the theme store, the custom library and the migration,
// as a window has.
const entries = new Map<string, string>();
const storage = {
  getItem: (key: string) => entries.get(key) ?? null,
  setItem: (key: string, value: string) => void entries.set(key, String(value)),
  removeItem: (key: string) => void entries.delete(key),
};
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: { localStorage: storage, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true },
});

const { BUILT_IN_THEMES } = await import('../src/renderer/src/lib/theme/palettes.ts');
const { getCustomThemes, invalidateCustomThemes, themeColorToHex, getThemeColorsForMode } = await import('../src/renderer/src/lib/theme/palette.ts');
const { classifyLegacyColors, legacySpaceTheme, migrateLegacyTheme, MIGRATED_APP_THEME_ID } = await import('../src/renderer/src/lib/theme/legacy-migration.ts');
const { stashLegacyAppColors } = await import('../src/renderer/src/lib/theme/legacy-stash.ts');
const { draftFromTheme, generateDraftAppearance, setDraftFamily, themeFromDraft } = await import('../src/renderer/src/lib/theme/editor-model.ts');

function reset() {
  entries.clear();
  invalidateCustomThemes();
}

const hexOf = (value: string) => themeColorToHex(value)!.slice(0, 7);
const t3Chat = BUILT_IN_THEMES.find((theme) => theme.id === 't3-chat')!;

test('a T3 Code pairing becomes its theme; the default and retired pairings the default theme', () => {
  assert.deepEqual(classifyLegacyColors({ accent: '#1b4ed8', surface: '#fcfcfc' }), { kind: 'default' });
  // Pairings were stored as rounded hex, so the match tolerates rounding.
  assert.deepEqual(
    classifyLegacyColors({ accent: hexOf(t3Chat.colors.accent), surface: hexOf(t3Chat.colors.canvas) }),
    { kind: 'built-in', id: 't3-chat' },
  );
  assert.deepEqual(classifyLegacyColors({ accent: '#5e81ac', surface: '#d8dee9' }), { kind: 'default' }, 'Nord is retired');
  assert.equal(classifyLegacyColors({ accent: '#bf4e8a', surface: '#f7eef3' }).kind, 'custom');
  assert.deepEqual(classifyLegacyColors(null), { kind: 'default' });
  // A preset pair with a main-area colour picked for one mode keeps that colour.
  const darkPicked = { accent: '#1b4ed8', surface: '#fcfcfc', lightSurface: '#fcfcfc', darkSurface: '#16212f' };
  assert.deepEqual(classifyLegacyColors(darkPicked), { kind: 'custom', colors: darkPicked });
  assert.equal(classifyLegacyColors({ accent: '#1b4ed8', surface: '#fcfcfc', lightSurface: '#f4f1ea' }).kind, 'custom');
  assert.deepEqual(classifyLegacyColors({ accent: '#1b4ed8', surface: '#fcfcfc', lightSurface: '#fcfcfc' }), { kind: 'default' }, 'a light colour equal to the pair changes nothing');
  // Choosing a pairing stored its own dark main area; that is still the preset.
  assert.deepEqual(classifyLegacyColors({ accent: '#1b4ed8', surface: '#fcfcfc', darkSurface: '#0a0a0a', lightSurface: null }), { kind: 'default' });
  assert.deepEqual(classifyLegacyColors({ accent: '#4b5058', surface: '#eceef1', darkSurface: '#0a0a0a' }), { kind: 'default' }, 'Graphite as chosen');
  assert.deepEqual(
    classifyLegacyColors({ accent: hexOf(t3Chat.colors.accent), surface: hexOf(t3Chat.colors.canvas), darkSurface: hexOf(t3Chat.variants!.dark!.canvas) }),
    { kind: 'built-in', id: 't3-chat' },
  );
});

test('picked colours migrate once into a theme of their own, and it is selected', () => {
  reset();
  stashLegacyAppColors({ accent: '#bf4e8a', surface: '#f7eef3', sidebarStrength: 40 });
  migrateLegacyTheme(storage);
  assert.equal(entries.get('cairnly:theme'), MIGRATED_APP_THEME_ID);
  const theme = getCustomThemes().find((entry) => entry.id === MIGRATED_APP_THEME_ID);
  assert.ok(theme, 'the generated theme is installed');
  assert.ok(getThemeColorsForMode(theme!, 'light') && getThemeColorsForMode(theme!, 'dark'), 'both modes');
  assert.equal(entries.get('cairnly:theme-legacy-app-colors'), undefined, 'the stash is consumed');

  // Once only: a later choice survives the next launch.
  entries.set('cairnly:theme', 'grove');
  stashLegacyAppColors({ accent: '#123456', surface: '#fafafa' });
  migrateLegacyTheme(storage);
  assert.equal(entries.get('cairnly:theme'), 'grove');
});

test('a profile from before the main-area colour keeps its second colour', () => {
  reset();
  // The shell gradient's second stop, with no surface key: the main area.
  stashLegacyAppColors({ accent: '#bf4e8a', accentSecondary: '#ffedd5' });
  assert.equal(JSON.parse(entries.get('cairnly:theme-legacy-app-colors')!).surface, '#ffedd5');
  migrateLegacyTheme(storage);
  const theme = getCustomThemes().find((entry) => entry.id === MIGRATED_APP_THEME_ID);
  assert.ok(theme, 'a theme is made from the pair');
  assert.equal(hexOf(getThemeColorsForMode(theme!, 'light')!.canvas), '#ffedd5');

  // An equal pair was solid, and an explicit null is Auto: neither is a surface.
  reset();
  stashLegacyAppColors({ accent: '#bf4e8a', accentSecondary: '#BF4E8A' });
  assert.equal(JSON.parse(entries.get('cairnly:theme-legacy-app-colors')!).surface, null);
  reset();
  stashLegacyAppColors({ accent: '#bf4e8a', surface: null, accentSecondary: '#ffedd5' });
  assert.equal(JSON.parse(entries.get('cairnly:theme-legacy-app-colors')!).surface, null);
});

test('a failed save keeps the picked colours for the next launch', () => {
  reset();
  stashLegacyAppColors({ accent: '#bf4e8a', surface: '#f7eef3' });
  const setItem = storage.setItem;
  // Storage is full: the library write fails, as the selection would.
  storage.setItem = (key, value) => {
    if (key !== 'cairnly:theme-legacy-app-colors') throw new DOMException('full', 'QuotaExceededError');
    setItem(key, value);
  };
  try {
    migrateLegacyTheme(storage);
  } finally {
    storage.setItem = setItem;
  }
  invalidateCustomThemes();
  assert.equal(entries.get('cairnly:theme'), undefined);
  assert.ok(entries.get('cairnly:theme-legacy-app-colors'), 'the picked colours are kept');

  migrateLegacyTheme(storage);
  assert.equal(entries.get('cairnly:theme'), MIGRATED_APP_THEME_ID);
  assert.ok(getCustomThemes().some((entry) => entry.id === MIGRATED_APP_THEME_ID));
  assert.equal(entries.get('cairnly:theme-legacy-app-colors'), undefined, 'consumed once saved');
});

test('a theme already chosen is never overwritten, and retired keys go', () => {
  reset();
  entries.set('cairnly:theme', 'ocean');
  entries.set('cairnly-desktop-theme', 'nord');
  stashLegacyAppColors({ accent: hexOf(t3Chat.colors.accent), surface: hexOf(t3Chat.colors.canvas) });
  migrateLegacyTheme(storage);
  assert.equal(entries.get('cairnly:theme'), 'ocean');
  assert.equal(entries.get('cairnly-desktop-theme'), undefined);
});

test('a Space wears its pairing\'s theme, the app\'s, or one made from its colours', () => {
  const space = { id: 'space_remote', name: 'Build' };
  assert.equal(legacySpaceTheme({ ...space, accent: '#1b4ed8', surface: '#fcfcfc' }), null);
  assert.equal(legacySpaceTheme({ ...space, accent: hexOf(t3Chat.colors.accent), surface: hexOf(t3Chat.colors.canvas) }), 't3-chat');
  const made = legacySpaceTheme({ ...space, accent: '#3f8f6a', surface: '#eef4f0', darkSurface: '#101a14' });
  assert.ok(made && typeof made === 'object');
  assert.equal(made.id, 'space-space-remote');
  assert.equal(made.label, 'Build');
  assert.ok(made.variants?.dark);
});

test('the editor saves both modes, re-derives a family, and generates from two colours', () => {
  reset();
  const draft = draftFromTheme(t3Chat, { duplicate: true, label: 'Orchid copy' });
  assert.equal(draft.editingId, null, 'a built-in is duplicated, never edited in place');

  const recoloured = setDraftFamily(draft, 'light', 'accent', '#0f766e');
  const light = recoloured.colors.light;
  assert.notEqual(light.accent, draft.colors.light.accent);
  // T3's family update carries the accent to focus and the terminal cursor.
  assert.equal(light.focus, light.accent);
  assert.equal(light.terminalCursor, light.accent);

  const generated = generateDraftAppearance(recoloured, 'dark', '#101418', '#60a5fa');
  assert.notEqual(generated.colors.dark.canvas, recoloured.colors.dark.canvas);

  const saved = themeFromDraft({ ...generated, modes: { light: true, dark: false } });
  assert.equal(saved.id, 'orchid-copy');
  assert.equal(saved.appearance, 'light');
  assert.equal(saved.variants, undefined, 'a mode left out is not saved');
});

test('a dark main area picked alone leaves light mode its own near-white, as before', async () => {
  const { themeFromLegacyColors } = await import('../src/renderer/src/lib/theme/legacy-migration.ts');
  // What master stored for a dark-mode pick: both surface and darkSurface, no light one.
  const theme = themeFromLegacyColors('t', 'T', { accent: '#1b4ed8', surface: '#16212f', darkSurface: '#16212f', lightSurface: null });
  const light = hexOf(theme.colors.canvas);
  const dark = hexOf(getThemeColorsForMode(theme, 'dark')!.canvas);
  assert.notEqual(light, dark, 'light mode is not painted with the dark colour');
  const [r, g, b] = [1, 3, 5].map((index) => parseInt(light.slice(index, index + 2), 16));
  assert.ok(Math.min(r!, g!, b!) > 225, `light canvas ${light} is a near-white`);
  assert.ok(b! >= r!, `and keeps the picked blue hue (${light})`);
});

test('a Space theme with both modes keeps the window following the OS in System mode', async () => {
  const { spaceNativeSource } = await import('../src/renderer/src/lib/theme/store.ts');
  const ocean = BUILT_IN_THEMES.find((theme) => theme.id === 'ocean')!;
  const lightOnly = { ...ocean, id: 'light-only', variants: undefined };
  reset();
  // System mode (the default): a two-mode theme leaves the OS in charge, so an
  // OS switch still reaches prefers-color-scheme; a one-mode theme pins its mode.
  assert.equal(spaceNativeSource(ocean, { appearance: 'dark' }), 'system');
  assert.equal(spaceNativeSource(lightOnly, { appearance: 'light' }), 'light');
  entries.set('cairnly-desktop-theme-mode', 'dark');
  assert.equal(spaceNativeSource(ocean, { appearance: 'dark' }), 'dark', 'a chosen mode is forced');
  reset();
});
