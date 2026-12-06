import test from 'node:test';
import assert from 'node:assert/strict';

import type { StructuredMessage } from 'cairnly-runtime-bindings';

import { advanceTranscript, createTranscriptState } from '../src/transcript.js';
import { displayRowCount, renderedRowCount } from '../src/timeline.js';

/**
 * A closing summary the model actually produces: one long Chinese paragraph.
 * It is a single rendered line, but the terminal wraps it across many rows —
 * and Ink clears the screen when the live area is as tall as the terminal.
 */
const LONG_SUMMARY = '这一轮我把文档里的每条断言都拿实际运行的行为核对了一遍，改掉了三处会直接误导用户的地方。'.repeat(30);

test('displayRowCount counts wrapped terminal rows, not line objects', () => {
  // 58 characters per line at 58 columns: nothing to wrap.
  assert.equal(displayRowCount('short line', 58), 1);
  // A line longer than the width occupies several rows.
  assert.ok(displayRowCount('x'.repeat(120), 58) === 3);
});

test('displayRowCount counts full-width characters as two columns', () => {
  // 30 Chinese characters are 60 columns wide: two rows at 50 columns.
  assert.equal(displayRowCount('中'.repeat(30), 50), 2);
});

test('renderedRowCount accounts for wrapping, not just the line count', () => {
  const message: StructuredMessage = {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    contentParts: [{ type: 'text', content: LONG_SUMMARY }],
  };
  let state = createTranscriptState();
  state = advanceTranscript(state, [message], { columns: 100, maxLiveRows: 1000 });

  const lineCount = state.live?.lines.length ?? 0;
  const rows = renderedRowCount(state.live as never, 100);
  assert.ok(rows > lineCount * 3, 'wrapped rows must exceed the line-object count');
  assert.ok(rows > 10, `the live block really occupies ${String(rows)} terminal rows`);
});

test('the live area stays within its row budget even for one long paragraph', () => {
  const message: StructuredMessage = {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    contentParts: [{ type: 'text', content: LONG_SUMMARY }],
  };
  let state = createTranscriptState();
  state = advanceTranscript(state, [message], { columns: 100, maxLiveRows: 12 });

  const rows = renderedRowCount(state.live as never, 100);
  assert.ok(rows <= 12, `live area took ${String(rows)} rows, budget was 12`);
  // Everything over the budget was printed above, not dropped.
  assert.ok(state.frozen.length > 0, 'the overflow must be printed, not discarded');
  const printedText = state.frozen.flatMap((item) => item.block.lines.map((line) => line.text)).join('');
  assert.ok(printedText.includes(LONG_SUMMARY.slice(0, 30)));
});
