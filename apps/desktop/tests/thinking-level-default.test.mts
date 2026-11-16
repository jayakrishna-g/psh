import assert from 'node:assert/strict';
import test from 'node:test';

import {
  defaultThinkingLevel,
  resolveEffectiveThinkingLevel,
} from '../src/renderer/src/features/chat/components/thinking-level.ts';

test('thinking defaults to max whenever the selected model advertises it', () => {
  assert.equal(defaultThinkingLevel(['low', 'high', 'max']), 'max');
  assert.equal(defaultThinkingLevel(['max', 'high']), 'max');
});

test('thinking falls back to the first advertised level when max is unavailable', () => {
  assert.equal(defaultThinkingLevel(['low', 'medium', 'high']), 'low');
  assert.equal(defaultThinkingLevel(['custom']), 'custom');
  assert.equal(defaultThinkingLevel([]), null);
});

test('a persisted valid thinking level remains selected even when max is available', () => {
  assert.equal(resolveEffectiveThinkingLevel(['low', 'high', 'max'], 'high'), 'high');
  assert.equal(resolveEffectiveThinkingLevel(['low', 'high', 'max'], null), 'max');
  assert.equal(resolveEffectiveThinkingLevel(['low', 'high'], 'max'), 'low');
});

test('catalog default applies to unset or invalid effort while a user override wins', () => {
  const levels = ['low', 'high', 'max'];
  assert.equal(resolveEffectiveThinkingLevel(levels, null, 'high'), 'high');
  assert.equal(resolveEffectiveThinkingLevel(levels, 'invalid', 'high'), 'high');
  assert.equal(resolveEffectiveThinkingLevel(levels, 'low', 'high'), 'low');
  assert.equal(defaultThinkingLevel(levels, 'invalid'), 'max');
  assert.equal(defaultThinkingLevel([], 'high'), null);
});
