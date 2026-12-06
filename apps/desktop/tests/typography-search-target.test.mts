import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Settings search can land on a Typography row that only Advanced shows.
const entries = new Map<string, string>();
const storage = {
  getItem: (key: string) => entries.get(key) ?? null,
  setItem: (key: string, value: string) => void entries.set(key, String(value)),
  removeItem: (key: string) => void entries.delete(key),
};
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: { localStorage: storage, electronAPI: { platform: "darwin" }, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
});

const { TypographySettings } = await import('../src/renderer/src/features/settings/components/appearance-settings.tsx');
const { SearchTargetContext } = await import('../src/renderer/src/features/settings/lib/settings-search-target.ts');
const { TooltipProvider } = await import('../src/renderer/src/ui/tooltip.tsx');

const render = (targetId: string | null) => renderToStaticMarkup(
  React.createElement(TooltipProvider, null,
    React.createElement(SearchTargetContext.Provider, { value: { targetId, onTargetHandled() {} } },
      React.createElement(TypographySettings))),
);

test('the Chinese font row waits behind Advanced until a search heads for it', () => {
  assert.equal(render(null).includes('id="setting-font-chinese"'), false, 'Advanced is off on a fresh profile');
  assert.equal(render('font-chinese').includes('id="setting-font-chinese"'), true, 'the search opens Advanced for its row');
  assert.equal(render('font-smoothing').includes('id="setting-font-smoothing"'), true, 'and so does one for font smoothing on macOS');
  assert.equal(entries.get('cairnly:typography-advanced'), undefined, 'the stored Advanced choice is left alone');
});
