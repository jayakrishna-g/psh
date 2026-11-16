import assert from 'node:assert/strict';
import test from 'node:test';

import {
  inlineHtmlFadesIn,
  rememberInlineHtmlHeight,
  rememberedInlineHtmlHeight,
} from '../src/renderer/src/features/chat/components/message-bubble/inline-html-memory.ts';

test('a remounted page starts at the height it last reported', () => {
  assert.equal(rememberedInlineHtmlHeight('call_a'), undefined);

  rememberInlineHtmlHeight('call_a', 320);
  rememberInlineHtmlHeight('call_a', 344);

  assert.equal(rememberedInlineHtmlHeight('call_a'), 344);
});

test('a page fades in once, and only when it appears in a live reply', () => {
  assert.equal(inlineHtmlFadesIn('call_live', true), true);
  // Remounted after completion, a chat switch or a scroll: no second fade.
  assert.equal(inlineHtmlFadesIn('call_live', true), false);
  assert.equal(inlineHtmlFadesIn('call_live', false), false);
  // History loaded later never fades.
  assert.equal(inlineHtmlFadesIn('call_history', false), false);
  assert.equal(inlineHtmlFadesIn('call_history', true), false);
});

test('only the most recent pages are remembered', () => {
  for (let index = 0; index < 600; index += 1) rememberInlineHtmlHeight(`page_${index}`, index + 40);

  assert.equal(rememberedInlineHtmlHeight('page_0'), undefined);
  assert.equal(rememberedInlineHtmlHeight('page_599'), 639);
  // Reading back an old page keeps it from being the next one dropped.
  rememberInlineHtmlHeight('page_100', 140);
  for (let index = 600; index < 699; index += 1) rememberInlineHtmlHeight(`page_${index}`, 1);
  assert.equal(rememberedInlineHtmlHeight('page_100'), 140);
});
