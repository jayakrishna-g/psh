import test from 'node:test';
import assert from 'node:assert/strict';

import type { StructuredMessage } from 'cairnly-runtime-bindings';

import { advanceTranscript, createTranscriptState, reflowTranscript } from '../src/transcript.js';
import { renderedRowCount } from '../src/timeline.js';

/**
 * A terminal resize reflows everything on screen: the same live block can
 * occupy far more rows at a narrower width. The split was computed for the old
 * width, so the component must recompute it — otherwise the live area grows
 * past the terminal, and Ink answers by clearing the screen and its scrollback.
 */

function user(): StructuredMessage {
  return { id: 'user-1', role: 'user', content: 'go', contentParts: [] };
}

/** Fits in a few rows at 200 columns, dozens at 40: no breaks to absorb it. */
function wideParagraph(marker = ''): StructuredMessage {
  return {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    contentParts: [
      { type: 'text', content: `${marker}${'这一轮我把文档里的每条断言都拿实际运行的行为核对了一遍。'.repeat(10)}` },
    ],
  };
}

test('reflowTranscript keeps the live area inside the budget at the new width', () => {
  const messages = [user(), wideParagraph()];
  const built = advanceTranscript(createTranscriptState('chat-1'), messages, {
    columns: 200,
    maxLiveRows: 12,
  });
  assert.ok(built.live, 'the streaming tail is live');
  assert.ok(renderedRowCount(built.live, 40) > 12, 'it would overflow once narrowed');

  const reflowed = reflowTranscript(built, messages, { columns: 40, maxLiveRows: 12 });

  assert.ok(reflowed.live, 'the tail is still live after the reflow');
  const rows = renderedRowCount(reflowed.live, 40);
  assert.ok(
    rows <= 12,
    `live area took ${String(rows)} rows after narrowing to 40 columns; `
      + 'the split must be recomputed for the new width',
  );
});

test('reflowTranscript moves overflow into the printed transcript, losing nothing', () => {
  const marker = 'REFLOWMARKER ';
  const message = wideParagraph(marker);
  const messages = [user(), message];

  const built = advanceTranscript(createTranscriptState('chat-1'), messages, {
    columns: 200,
    maxLiveRows: 12,
  });
  const reflowed = reflowTranscript(built, messages, { columns: 40, maxLiveRows: 12 });

  const printed = [
    ...reflowed.frozen.flatMap((item) => item.block.lines.map((line) => line.text)),
    ...(reflowed.live ? reflowed.live.lines.map((line) => line.text) : []),
  ].join('\n');

  assert.equal(
    printed.split(marker).length - 1,
    1,
    'the text is printed exactly once, whichever half of the split it lands in',
  );
});

test('reflowTranscript at the same width prints nothing new', () => {
  const messages = [user(), wideParagraph()];
  const built = advanceTranscript(createTranscriptState('chat-1'), messages, {
    columns: 100,
    maxLiveRows: 12,
  });

  const again = reflowTranscript(built, messages, { columns: 100, maxLiveRows: 12 });

  assert.equal(again.frozen.length, built.frozen.length, 'no segment is printed twice');
  assert.equal(
    again.live ? renderedRowCount(again.live, 100) : 0,
    built.live ? renderedRowCount(built.live, 100) : 0,
    'the live area is unchanged',
  );
});
