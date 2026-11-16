import assert from 'node:assert/strict';
import test from 'node:test';
import 'culori/css';
import { parse, wcagContrast } from 'culori/fn';
import {
  BUILT_IN_THEMES,
  T3_CODE_LIGHT_THEME_COLORS,
  THEME_COLOR_ROLES,
  type ThemeColors,
  type ThemeDefinition,
} from '../src/renderer/src/lib/theme/palettes.ts';
import {
  createVividThemeColors,
  getStandardThemeColors,
  getThemeColorsForMode,
  parseThemeFile,
  serializeThemeFile,
  toCanonicalThemeColor,
} from '../src/renderer/src/lib/theme/palette.ts';
import { appearanceContrastVariables, themeRoleVariables } from '../src/renderer/src/lib/theme/project.ts';
import { resolveTheme, writeThemeTokens } from '../src/renderer/src/lib/theme/store.ts';

const everyPalette = (): Array<{ name: string; colors: ThemeColors }> => [
  { name: 'T3 Code light', colors: getStandardThemeColors('light') },
  { name: 'T3 Code dark', colors: getStandardThemeColors('dark') },
  ...BUILT_IN_THEMES.flatMap((theme: ThemeDefinition) => (['light', 'dark'] as const).flatMap((appearance) => {
    const colors = getThemeColorsForMode(theme, appearance);
    return colors ? [{ name: `${theme.label} ${appearance}`, colors }] : [];
  })),
];

test('every role is published whole under T3\'s variable names', () => {
  const variables = themeRoleVariables(T3_CODE_LIGHT_THEME_COLORS);
  assert.equal(Object.keys(variables).length, THEME_COLOR_ROLES.length);
  assert.equal(variables['--app-theme-canvas'], T3_CODE_LIGHT_THEME_COLORS.canvas);
  assert.equal(variables['--app-theme-terminal-selection-background'], T3_CODE_LIGHT_THEME_COLORS.terminalSelection);
  for (const value of Object.values(variables)) assert.ok(parse(value), value);
});

test('built-in themes keep text and buttons at WCAG AA on the surfaces theme.css puts them on', () => {
  const pairs: Array<[keyof ThemeColors, keyof ThemeColors]> = [
    ['text', 'canvas'],
    ['text', 'surface'],
    ['text', 'surfaceOverlay'],
    ['mutedForeground', 'canvas'],
    ['sidebarForeground', 'sidebar'],
    ['messageActionForeground', 'messageAction'],
    ['messageForeground', 'messageSurface'],
  ];
  for (const palette of everyPalette()) {
    for (const [text, surface] of pairs) {
      const ratio = wcagContrast(palette.colors[text], palette.colors[surface]);
      assert.ok(ratio >= 4.45, `${palette.name}: ${text} on ${surface} is ${ratio.toFixed(2)}:1`);
    }
  }
});

test('the contrast slider splits as T3\'s appearanceContrast.ts does', () => {
  assert.deepEqual(appearanceContrastVariables(100), {
    '--appearance-contrast-base': '100%',
    '--appearance-contrast-boost': '0%',
    '--appearance-contrast-border-boost': '0%',
  });
  assert.deepEqual(appearanceContrastVariables(150), {
    '--appearance-contrast-base': '100%',
    '--appearance-contrast-boost': '50%',
    '--appearance-contrast-border-boost': '12.5%',
  });
  assert.equal(appearanceContrastVariables(20)['--appearance-contrast-base'], '50%');
});

test('a selected theme sets its roles; the unthemed palette clears them for theme.css', () => {
  const style = new Map<string, string>();
  const classes = new Set<string>();
  const root = {
    dataset: {} as DOMStringMap,
    classList: {
      toggle: (name: string, on?: boolean) => (on ? classes.add(name) : classes.delete(name), Boolean(on)),
      add: (name: string) => void classes.add(name),
      remove: (name: string) => void classes.delete(name),
    },
    style: {
      setProperty: (name: string, value: string) => void style.set(name, value),
      removeProperty: (name: string) => (style.delete(name), ''),
    },
  };
  const grove = BUILT_IN_THEMES.find((theme) => theme.id === 'grove')!;
  writeThemeTokens(root as never, { appearance: 'dark', themeId: 'grove', colors: grove.variants!.dark! }, 120);
  assert.equal(root.dataset.themeId, 'grove');
  assert.ok(classes.has('dark'));
  assert.equal(style.get('--app-theme-canvas'), grove.variants!.dark!.canvas);
  assert.equal(style.get('--appearance-contrast-boost'), '20%');

  writeThemeTokens(root as never, { appearance: 'light', themeId: null, colors: getStandardThemeColors('light') }, 100);
  assert.equal(root.dataset.themeId, undefined);
  assert.ok(!classes.has('dark'));
  assert.equal(style.has('--app-theme-canvas'), false);
});

test('a theme file round-trips and stays interchangeable with T3 Code', () => {
  const theme = BUILT_IN_THEMES.find((entry) => entry.id === 'ocean')!;
  const parsed = parseThemeFile(JSON.parse(serializeThemeFile({ ...theme, id: 'my-ocean', label: 'My Ocean' })));
  assert.equal(parsed.id, 'my-ocean');
  assert.equal(parsed.appearance, theme.appearance);
  assert.deepEqual(Object.keys(parsed.colors).sort(), [...THEME_COLOR_ROLES].sort());
  assert.equal(parsed.colors.canvas, toCanonicalThemeColor(theme.colors.canvas));
  assert.ok(parsed.variants?.dark);
  assert.throws(() => parseThemeFile({ version: 1, id: 'dark', name: 'x', appearance: 'dark', colors: { canvas: '#000' } }), /reserved/);
  assert.throws(() => parseThemeFile({ version: 1, name: 'x', appearance: 'dark', colors: { canvas: 'var(--x)' } }), /literal CSS color/);
});

test('a theme follows the mode, a mix picks each half, and a Space theme wins', () => {
  const base = { halves: null, systemDark: false, space: null } as const;
  assert.equal(resolveTheme({ ...base, theme: 'system', appearanceMode: 'system', systemDark: true }).appearance, 'dark');
  assert.equal(resolveTheme({ ...base, theme: 'system', appearanceMode: 'light' }).themeId, null);

  const grove = resolveTheme({ ...base, theme: 'grove', appearanceMode: 'dark' });
  assert.equal(grove.themeId, 'grove');
  assert.equal(grove.appearance, 'dark');

  const mixed = resolveTheme({ ...base, theme: 'grove', appearanceMode: 'dark', halves: { dark: 'ember' } });
  assert.equal(mixed.themeId, 'ember');

  const space: ThemeDefinition = {
    id: 'space-work', label: 'Work', appearance: 'light',
    colors: createVividThemeColors('light', '#f4f0e8', '#bf6a4e'),
  };
  const withSpace = resolveTheme({ ...base, theme: 'grove', appearanceMode: 'dark', space });
  assert.equal(withSpace.themeId, 'space-work');
  // A light-only theme is worn light whatever the mode asks.
  assert.equal(withSpace.appearance, 'light');
});

test('glass opacity is one value every glass mixes by, solid and unblurred at 100', async () => {
  const { applyAppearancePreference } = await import('../src/renderer/src/lib/theme/appearance.ts');
  const properties = new Map<string, string>();
  const root = {
    dataset: {} as DOMStringMap,
    style: {
      setProperty: (name: string, value: string) => void properties.set(name, value),
      removeProperty: (name: string) => (properties.delete(name), ''),
    },
  };
  applyAppearancePreference(root, { glassOpacity: 70, chatWidth: 'wide' });
  assert.deepEqual(Object.fromEntries(properties), { '--glass-opacity': '70%' });
  assert.equal(root.dataset.chatWidth, 'wide');
  applyAppearancePreference(root, { glassOpacity: 100, chatWidth: 'wide' });
  assert.deepEqual(Object.fromEntries(properties), { '--glass-opacity': '100%', '--glass-blur': '0px' });
  applyAppearancePreference(root, { glassOpacity: 85, chatWidth: 'full' });
  assert.deepEqual(Object.fromEntries(properties), { '--glass-opacity': '85%' });
  assert.equal(root.dataset.chatWidth, 'full');
});
