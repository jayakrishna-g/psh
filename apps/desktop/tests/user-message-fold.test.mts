import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { USER_MESSAGE_FOLD_PX, foldsUserMessage } = await import(
  '../src/renderer/src/features/chat/lib/user-message-fold.ts'
);
const { Bubble, BubbleContent } = await import('../src/renderer/src/ui/bubble.tsx');

test('a message folds past 176px, as T3 Code folds it', () => {
  assert.equal(USER_MESSAGE_FOLD_PX, 176);
  assert.equal(foldsUserMessage(176), false, 'exactly 176px shows whole');
  assert.equal(foldsUserMessage(177), true);
  assert.equal(foldsUserMessage(40), false);
});

test("the user's bubble is T3 Code's shape: 16px corners, 12px padding, no edge", () => {
  const html = renderToStaticMarkup(
    React.createElement(Bubble, { variant: 'tinted' }, React.createElement(BubbleContent, null, 'hi')),
  ).replaceAll('&amp;', '&').replaceAll('&gt;', '>');
  for (const utility of ['*:data-[slot=bubble-content]:rounded-2xl', '*:data-[slot=bubble-content]:p-3', '*:data-[slot=bubble-content]:border-0']) {
    assert.ok(html.includes(utility), `tinted bubble has ${utility}`);
  }
});
