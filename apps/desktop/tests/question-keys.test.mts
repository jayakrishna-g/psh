import assert from 'node:assert/strict';
import test from 'node:test';

import {
  optionIndexForKey,
  toggledAnswer,
} from '../src/renderer/src/features/chat/components/chat-shell/question-keys.ts';

const key = (k: string, extra: Partial<KeyboardEvent> = {}) =>
  ({ key: k, metaKey: false, ctrlKey: false, altKey: false, isComposing: false, repeat: false, ...extra });

test('number keys 1–9 pick the options in order', () => {
  assert.equal(optionIndexForKey(key('1')), 0);
  assert.equal(optionIndexForKey(key('4')), 3);
  assert.equal(optionIndexForKey(key('9')), 8);
  for (const other of ['0', 'a', 'Enter', ' ', '10', '!']) {
    assert.equal(optionIndexForKey(key(other)), null, other);
  }
});

test('chords, held keys and IME composition never pick an option', () => {
  // Cmd/Ctrl+number belong to the app (tabs, the chat switcher).
  assert.equal(optionIndexForKey(key('1', { metaKey: true })), null);
  assert.equal(optionIndexForKey(key('1', { ctrlKey: true })), null);
  assert.equal(optionIndexForKey(key('1', { altKey: true })), null);
  assert.equal(optionIndexForKey(key('1', { repeat: true })), null);
  assert.equal(optionIndexForKey(key('1', { isComposing: true })), null);
});

test('a key toggles an option in a multi-select answer', () => {
  assert.deepEqual(toggledAnswer(null, 'Tests'), ['Tests']);
  assert.deepEqual(toggledAnswer(['Tests'], 'Docs'), ['Tests', 'Docs']);
  assert.deepEqual(toggledAnswer(['Tests', 'Docs'], 'Tests'), ['Docs']);
  // A typed single answer is not a selection to extend.
  assert.deepEqual(toggledAnswer('typed', 'Docs'), ['Docs']);
});
