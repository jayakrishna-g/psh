import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';

import {
  checkinChoices,
  DEFAULT_GOAL_MODE,
  formatTokenBudget,
  roundChoices,
  tokenChoices,
} from '../src/renderer/src/features/settings/lib/goal-mode.ts';

const { GoalModeView } = await import(
  '../src/renderer/src/features/settings/components/GoalModeSettings.tsx'
);

// The reset button reads its own label through react-i18next.
await createInstance().use(initReactI18next).init({ lng: 'en', resources: { en: { settings: {} } } });

// Translations stand in as the key itself, with any values after it.
const t = (key: string, options: Record<string, unknown> = {}) =>
  [key, ...Object.values(options).map(String)].join(' ');

function render(props: Partial<Parameters<typeof GoalModeView>[0]> = {}) {
  return renderToStaticMarkup(React.createElement(GoalModeView, {
    t,
    preferences: { max_rounds: 24, max_tokens: null, checkin_minutes: 30 },
    disabled: false,
    failed: false,
    onChange: () => {},
    ...props,
  }));
}

/** What a select shows, without its markup. */
const shown = (html: string, id: string) =>
  (html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>([\\s\\S]*?)</button>`))?.[1] ?? '').replace(/<[^>]+>/g, '');

test('the choices are the presets, in order, keeping a saved value that is not one', () => {
  assert.deepEqual(roundChoices(24), [8, 12, 16, 24, 32, 48, 64, 100]);
  assert.deepEqual(roundChoices(40), [8, 12, 16, 24, 32, 40, 48, 64, 100]);
  assert.deepEqual(tokenChoices(null), [200_000, 500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000]);
  assert.deepEqual(tokenChoices(750_000), [200_000, 500_000, 750_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000]);
  assert.deepEqual(checkinChoices(30), [5, 10, 15, 30, 60, 120]);
});

test('a token budget reads the way the command spells it', () => {
  // The same shorthand `/goal --tokens 2M` accepts, so the two agree.
  assert.equal(formatTokenBudget(2_000_000), '2M');
  assert.equal(formatTokenBudget(500_000), '500k');
  assert.equal(formatTokenBudget(1_234), '1234');
});

test('the defaults show all three rows with nothing to reset', () => {
  const html = render();
  assert.equal(shown(html, 'goal-mode-rounds'), 'goal_mode_rounds_value 24');
  assert.equal(shown(html, 'goal-mode-tokens'), 'goal_mode_tokens_none');
  assert.equal(shown(html, 'goal-mode-checkin'), 'goal_mode_checkin_value 30');
  assert.ok(html.includes('goal_mode_rounds_desc'));
  assert.ok(html.includes('goal_mode_tokens_desc'));
  assert.ok(html.includes('goal_mode_checkin_desc'));
  assert.doesNotMatch(html, /reset_setting/);
  assert.doesNotMatch(html, /role="alert"/);
});

test('a changed value offers a reset, and the default does not', () => {
  const changed = render({ preferences: { max_rounds: 40, max_tokens: 2_000_000, checkin_minutes: 10 } });
  assert.equal(shown(changed, 'goal-mode-rounds'), 'goal_mode_rounds_value 40');
  assert.equal(shown(changed, 'goal-mode-tokens'), 'goal_mode_tokens_value 2M');
  assert.equal(shown(changed, 'goal-mode-checkin'), 'goal_mode_checkin_value 10');
  assert.match(changed, /reset_setting/);
});

test('no token budget is the default, and reads as a choice rather than a blank', () => {
  // What every goal had before this section existed: bounded by rounds
  // alone. The trigger has to say so, because an empty control would read as
  // "not loaded yet" rather than "no budget".
  assert.equal(DEFAULT_GOAL_MODE.max_tokens, null);
  assert.equal(shown(render(), 'goal-mode-tokens'), 'goal_mode_tokens_none');
  // A budget shows its own value, in the command's shorthand.
  const set = render({ preferences: { max_rounds: 24, max_tokens: 2_000_000, checkin_minutes: 30 } });
  assert.equal(shown(set, 'goal-mode-tokens'), 'goal_mode_tokens_value 2M');
});

test('a failed load says so and offers a reload', () => {
  const html = render({ preferences: undefined, disabled: true, failed: true, onReload: () => {} });
  assert.match(html, /role="alert"/);
  assert.ok(html.includes('goal_mode_save_error'));
  assert.ok(html.includes('automatic_model_fallback_reload'));
});

test('while a save is in flight the rows cannot be changed again', () => {
  const html = render({ disabled: true });
  for (const id of ['goal-mode-rounds', 'goal-mode-tokens', 'goal-mode-checkin']) {
    const button = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`))?.[0] ?? '';
    assert.match(button, /\s(?:data-)?disabled=/, id);
  }
});
