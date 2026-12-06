import test from 'node:test';
import assert from 'node:assert/strict';

import type { StructuredMessage } from 'cairnly-runtime-bindings';

import { advanceTranscript, createTranscriptState, finalizeTranscript } from '../src/transcript.js';
import { renderedRowCount } from '../src/timeline.js';

function visibleText(state: ReturnType<typeof createTranscriptState>): string {
  return [
    ...state.frozen.flatMap((item) => item.block.lines.map((line) => line.text)),
    ...(state.live ? state.live.lines.map((line) => line.text) : []),
  ].join('\n');
}

/**
 * The turn that broke: 40 settled tool calls interleaved with notes, then a
 * closing summary long enough to wrap across many rows. Everything in the
 * message must reach the screen exactly once, whatever the row budget is.
 */
function realisticTurn(): StructuredMessage {
  const parts: StructuredMessage['contentParts'] = [];
  for (let index = 0; index < 40; index += 1) {
    parts.push({ type: 'reasoning', content: `thinking ${String(index)}` });
    parts.push({ type: 'text', content: `note-${String(index)} done\n\n` });
    parts.push({ type: 'tool_call', id: `tc-${String(index)}`, name: 'execute', args: '{}', state: 'completed' });
  }
  parts.push({
    type: 'text',
    content: `FINAL-MARKER ${'这一轮我把文档里的每条断言都拿实际运行的行为核对了一遍。'.repeat(40)}`,
  });
  return { id: 'assistant-1', role: 'assistant', content: '', contentParts: parts };
}

test('a long turn loses nothing and prints each note once, at a tight row budget', () => {
  const message = realisticTurn();
  const total = message.contentParts.length;
  const user: StructuredMessage = { id: 'user-1', role: 'user', content: 'go', contentParts: [] };

  let state = createTranscriptState();
  for (let count = 1; count <= total; count += 1) {
    const partial: StructuredMessage = { ...message, contentParts: message.contentParts.slice(0, count) };
    state = advanceTranscript(state, [user, partial], { columns: 100, maxLiveRows: 12 });

    const rows = state.live ? renderedRowCount(state.live, 100) : 0;
    assert.ok(rows <= 12, `live area took ${String(rows)} rows at part ${String(count)}`);
  }
  state = finalizeTranscript(state, [user, { ...message, finishReason: 'stop' }], { columns: 100, maxLiveRows: 12 });

  const text = visibleText(state);
  // No note is lost and none is printed twice.
  for (let index = 0; index < 40; index += 1) {
    const occurrences = text.split(`note-${String(index)} done`).length - 1;
    assert.equal(occurrences, 1, `note ${String(index)} appeared ${String(occurrences)} times`);
  }
  // The long closing summary survives, in one piece.
  assert.equal(text.split('FINAL-MARKER').length - 1, 1, 'the summary must be printed exactly once');
  const printed = text.replace(/\s+/g, '');
  assert.ok(
    printed.includes('这一轮我把文档里的每条断言都拿实际运行的行为核对了一遍。'.repeat(40).replace(/\s+/g, '')),
    'the whole summary text must reach the screen',
  );
});

test('overflow text is printed above, not dropped or reordered', () => {
  const marker = 'MIDDLEMARKER';
  const body = `${'alpha '.repeat(80)} ${marker} ${'bravo '.repeat(80)}`;
  const message: StructuredMessage = {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    contentParts: [{ type: 'text', content: body }],
  };

  let state = createTranscriptState();
  state = advanceTranscript(state, [message], { columns: 60, maxLiveRows: 6 });
  assert.ok(state.frozen.length > 0, 'text over the budget is printed above');
  assert.ok((state.live ? renderedRowCount(state.live, 60) : 0) <= 6);

  state = finalizeTranscript(state, [{ ...message, finishReason: 'stop' }], { columns: 60, maxLiveRows: 6 });
  const text = visibleText(state);
  assert.equal(text.split(marker).length - 1, 1, 'the marker appears once');
  assert.ok(text.includes('alpha'), 'the head is present');
  assert.ok(text.includes('bravo'), 'the tail is present');
  // Order is preserved: head, marker, tail.
  assert.ok(text.indexOf('alpha') < text.indexOf(marker));
  assert.ok(text.indexOf(marker) < text.indexOf('bravo'));
});
