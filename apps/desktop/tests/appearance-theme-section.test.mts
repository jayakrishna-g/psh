import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Settings → Appearance, rendered: T3 Code's mode, gallery and mix, and the
// Interface section's contrast and glass, with the unthemed palette selected on a fresh profile.
const entries = new Map<string, string>();
const storage = {
  getItem: (key: string) => entries.get(key) ?? null,
  setItem: (key: string, value: string) => void entries.set(key, String(value)),
  removeItem: (key: string) => void entries.delete(key),
};
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });

const { AppearanceThemeSection } = await import('../src/renderer/src/features/settings/components/theme/AppearanceThemeSection.tsx');
const { BUILT_IN_THEMES } = await import('../src/renderer/src/lib/theme/palettes.ts');
const { TooltipProvider } = await import('../src/renderer/src/ui/tooltip.tsx');
const { setTheme, setAppearanceContrast } = await import('../src/renderer/src/lib/theme/store.ts');

const render = () => renderToStaticMarkup(
  React.createElement(TooltipProvider, null, React.createElement(AppearanceThemeSection)),
);
const radios = (html: string) => [...html.matchAll(/role="radio" aria-checked="(true|false)"(?: aria-label="([^"]*)")?/g)];

test('the mode is three choices, System on a fresh profile', () => {
  const modes = radios(render()).slice(0, 3);
  assert.equal(modes.length, 3);
  assert.deepEqual(modes.map((match) => match[1]), ['false', 'false', 'true']);
});

test('the gallery offers the unthemed palette and every built-in, the first selected', () => {
  const cards = radios(render()).slice(3);
  assert.equal(cards.length, BUILT_IN_THEMES.length + 1);
  assert.equal(cards[0]![1], 'true');
  assert.ok(cards.slice(1).every((card) => card[1] === 'false'));
});

test('a stored theme is the one marked selected', () => {
  setTheme('grove');
  try {
    const cards = radios(render()).slice(3);
    const index = BUILT_IN_THEMES.findIndex((theme) => theme.id === 'grove') + 1;
    assert.equal(cards[index]![1], 'true');
    assert.equal(cards[0]![1], 'false');
  } finally {
    setTheme('system');
  }
});

test('Interface reads out contrast and glass opacity, clamped to their ranges', async () => {
  const { InterfaceSettings } = await import('../src/renderer/src/features/settings/components/appearance-settings.tsx');
  const interfaceHtml = () => renderToStaticMarkup(
    React.createElement(TooltipProvider, null, React.createElement(InterfaceSettings)),
  );
  const readouts = () => [...interfaceHtml().matchAll(/<output[^>]*>(\d+)%<\/output>/g)].map((match) => match[1]);
  // Glass opacity defaults to 30% (T3 Code's is 80%).
  assert.deepEqual(readouts(), ['100', '30']);
  setAppearanceContrast(260);
  try {
    assert.deepEqual(readouts(), ['200', '30']);
  } finally {
    setAppearanceContrast(100);
  }
});
