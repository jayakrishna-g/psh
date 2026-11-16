/**
 * Auto mode lives in the permission picker.
 *
 * The picker answers one question — who approves what the agent wants to do?
 * You (Ask Permission), nobody (Bypass Permission), or a review model (Auto).
 * It shipped first as a checkbox beside Incognito, which made
 * "Ask Permission + Auto" a state a user has to interpret and hid the option
 * where nobody looked for it.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ShieldCheckIcon, ShieldQuestionIcon } from 'lucide-react';

const COMPOSER = new URL(
  '../src/renderer/src/features/chat/components/chat-input-composer.tsx',
  import.meta.url,
);
const source = readFileSync(COMPOSER, 'utf8');

test('Auto is one of the permission modes, between Ask and Bypass', () => {
  const modes = source.slice(source.indexOf('const MODES = ['));
  const order = ['composer_mode_ask_permission', 'composer_mode_auto', 'composer_mode_plan', 'composer_mode_bypass_permission']
    .map((key) => modes.indexOf(key));

  assert.ok(order.every((i) => i > 0), 'all four modes must be listed');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'Auto must sit after Ask Permission');
  assert.ok(
    order[1] < order[3],
    'and before Bypass Permission — the list runs from most to least supervised',
  );
});

test('choosing Auto sends edit + auto_mode, never a fourth harness mode', () => {
  // The runtime only knows edit / plan / dangerous-edit. "auto" is a value for
  // this dropdown; on the wire it has to be the pair the runtime validates.
  assert.match(source, /updatePreferences\(\{ mode: 'edit', auto_mode: true \}\)/);
});

test('choosing any other mode clears auto_mode', () => {
  // Otherwise a stale auto_mode could sit behind a "Bypass Permission" label —
  // the posture shown would not be the posture in force, which is the exact
  // confusion this picker exists to remove.
  assert.match(source, /updatePreferences\(\{ mode: value, auto_mode: false \}\)/);
});

test('the trigger shows Auto when auto mode is on', () => {
  assert.match(source, /autoMode && selectedMode === 'edit' \? AUTO_MODE_VALUE : selectedMode/);
});

test('the visible label is derived from the same value the Select uses', async () => {
  // Caught in review: the label was computed from `selectedMode`, which stays
  // `edit` under auto mode. The open list showed Auto selected while the
  // trigger still read "Ask Permission" — the posture on screen disagreeing
  // with the posture in force, which is exactly what this picker is for. The
  // trigger's label and icon are both read off the option for its value.
  const { ComposerOptionSelect } = await import('../src/renderer/src/features/chat/components/composer-option-select.tsx');
  const options = [
    { value: 'edit', icon: ShieldQuestionIcon, label: 'Ask Permission' },
    { value: 'auto', icon: ShieldCheckIcon, label: 'Auto' },
  ];
  const html = renderToStaticMarkup(React.createElement(ComposerOptionSelect, { value: 'auto', options, onChange() {} }));
  const trigger = html.slice(0, html.indexOf('</button>'));
  assert.match(trigger, /data-composer-mode-label="true">Auto</);
  assert.match(trigger, /lucide-shield-check/);
  assert.doesNotMatch(trigger, /Ask Permission|lucide-shield-question/);
});

test('both locales label the mode', () => {
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(
      readFileSync(new URL(`../../../packages/localization/renderer/${locale}/chat.json`, import.meta.url), 'utf8'),
    );
    assert.ok(strings.composer_mode_auto, `${locale} is missing composer_mode_auto`);
    assert.ok(strings.composer_mode_ask_permission, `${locale} lost an existing mode label`);
  }
});
