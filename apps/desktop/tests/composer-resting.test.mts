import assert from 'node:assert/strict';
import test from 'node:test';

const { shouldRestComposer } = await import(
  '../src/renderer/src/features/chat/components/composer-resting.ts'
);

test('a chat outside git keeps the resting composer, in use or not', () => {
  assert.equal(shouldRestComposer({ resting: true, expanded: false, dropping: false }), true);
  assert.equal(shouldRestComposer({ resting: false, expanded: false, dropping: false }), false, 'git chats keep the full composer');
});

test('the full-height editor and a drop still take the whole card', () => {
  assert.equal(shouldRestComposer({ resting: true, expanded: true, dropping: false }), false);
  assert.equal(shouldRestComposer({ resting: true, expanded: false, dropping: true }), false);
});
