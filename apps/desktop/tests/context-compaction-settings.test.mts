import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';

import { percentChoices, tokenChoices } from '../src/renderer/src/features/settings/lib/context-compaction.ts';

const { ContextCompactionView } = await import(
  '../src/renderer/src/features/settings/components/ContextCompactionSettings.tsx'
);

// The reset button reads its own label through react-i18next.
await createInstance().use(initReactI18next).init({ lng: 'en', resources: { en: { settings: {} } } });

// Translations stand in as the key itself, with any values after it.
const t = (key: string, options: Record<string, unknown> = {}) =>
  [key, ...Object.values(options).map(String)].join(' ');

function render(props: Partial<Parameters<typeof ContextCompactionView>[0]> = {}) {
  return renderToStaticMarkup(React.createElement(ContextCompactionView, {
    t,
    preferences: { threshold_percent: 85, threshold_tokens: null },
    disabled: false,
    failed: false,
    onChange: () => {},
    ...props,
  }));
}

const trigger = (html: string, id: string) => html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`))?.[0] ?? '';
// The attribute, not the `data-disabled:` styles in the class.
const DISABLED = /\s(?:data-)?disabled=/;
// What a select shows, without its markup.
const shown = (html: string, id: string) =>
  (html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>([\\s\\S]*?)</button>`))?.[1] ?? '').replace(/<[^>]+>/g, '');

test('the choices are the presets, in order, keeping a saved value that is not one', () => {
  assert.deepEqual(percentChoices(85), [50, 60, 70, 75, 80, 85, 90, 95]);
  assert.deepEqual(percentChoices(65), [50, 60, 65, 70, 75, 80, 85, 90, 95]);
  assert.deepEqual(tokenChoices(null), [64_000, 128_000, 200_000, 256_000, 400_000, 500_000]);
  assert.deepEqual(tokenChoices(300_000), [64_000, 128_000, 200_000, 256_000, 300_000, 400_000, 500_000]);
});

test('the defaults show both rows with nothing to reset', () => {
  const html = render();
  assert.equal(shown(html, 'context-compaction-percent'), 'context_compaction_percent_value 85');
  assert.equal(shown(html, 'context-compaction-tokens'), 'context_compaction_tokens_none');
  assert.ok(html.includes('context_compaction_percent_desc'));
  assert.ok(html.includes('context_compaction_tokens_desc'));
  assert.doesNotMatch(html, /reset_setting/);
  assert.doesNotMatch(html, /role="alert"/);
});

test('each changed value offers its own reset', () => {
  const percentOnly = render({ preferences: { threshold_percent: 70, threshold_tokens: null } });
  assert.equal(percentOnly.match(/reset_setting/g)?.length, 1);
  const both = render({ preferences: { threshold_percent: 70, threshold_tokens: 200_000 } });
  assert.equal(both.match(/reset_setting/g)?.length, 2);
  assert.equal(shown(both, 'context-compaction-percent'), 'context_compaction_percent_value 70');
  assert.equal(shown(both, 'context-compaction-tokens'), 'context_compaction_tokens_value 200K');
});

test('nothing can be reset or changed before the Runtime answers', () => {
  const ids = ['context-compaction-percent', 'context-compaction-tokens'];
  const loading = render({ preferences: undefined, disabled: true });
  assert.doesNotMatch(loading, /reset_setting/);
  for (const id of ids) assert.match(trigger(loading, id), DISABLED, id);
  const loaded = render();
  for (const id of ids) assert.doesNotMatch(trigger(loaded, id), DISABLED, id);
});

test('a failure says so, and offers a reload only when the read failed', () => {
  const saveFailed = render({ failed: true });
  assert.ok(saveFailed.includes('context_compaction_save_error'));
  assert.doesNotMatch(saveFailed, /automatic_model_fallback_reload/);
  const readFailed = render({ failed: true, preferences: undefined, onReload: () => {} });
  assert.ok(readFailed.includes('automatic_model_fallback_reload'));
});
