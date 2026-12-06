import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { TimelineItem } from 'cairnly-runtime-bindings/timeline';
import {
  buildAssistantWorkDurations,
  formatWorkDuration,
  hasToolCall,
  latestResumableTurn,
  latestTurnError,
  partitionCompletedTimeline,
  repeatsTurnError,
  timelineItemKey,
  turnOutcome,
} from '../src/renderer/src/features/chat/components/message-bubble/assistant-message-layout.ts';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('completed assistant timelines keep only the final text outside agent work', () => {
  const timeline: TimelineItem[] = [
    { kind: 'text', content: 'I will inspect it.' },
    {
      kind: 'activity-group',
      steps: [{ kind: 'reasoning', content: 'Checking the implementation.' }],
    },
    { kind: 'text', content: 'The final answer.' },
  ];

  const layout = partitionCompletedTimeline(timeline);

  assert.deepEqual(layout.workItems.map(({ index }) => index), [0, 1]);
  assert.deepEqual(layout.finalItem, { item: timeline[2], index: 2 });
  assert.deepEqual(layout.resultItems, []);
});

test('completed assistant timelines avoid empty disclosures for final-only answers', () => {
  const timeline: TimelineItem[] = [{ kind: 'text', content: 'Done.' }];
  const layout = partitionCompletedTimeline(timeline);

  assert.deepEqual(layout.workItems, []);
  assert.deepEqual(layout.finalItem, { item: timeline[0], index: 0 });
  assert.deepEqual(layout.resultItems, []);
});

test('activity-only assistant timelines remain accessible inside agent work', () => {
  const timeline: TimelineItem[] = [
    {
      kind: 'activity-group',
      steps: [{ kind: 'reasoning', content: 'No final text arrived.' }],
    },
  ];
  const layout = partitionCompletedTimeline(timeline);

  assert.deepEqual(layout.workItems, [{ item: timeline[0], index: 0 }]);
  assert.equal(layout.finalItem, null);
  assert.deepEqual(layout.resultItems, []);
});

test('published Scratchpad outputs remain visible outside completed agent work', () => {
  const published = {
    kind: 'scratch-ref',
    part: { type: 'scratch_ref' },
  } as TimelineItem;
  const timeline: TimelineItem[] = [
    {
      kind: 'activity-group',
      steps: [{ kind: 'reasoning', content: 'Preparing the output.' }],
    },
    { kind: 'text', content: 'Here is the report.' },
    published,
  ];

  const layout = partitionCompletedTimeline(timeline);

  assert.deepEqual(layout.workItems.map(({ index }) => index), [0]);
  assert.deepEqual(layout.finalItem, { item: timeline[1], index: 1 });
  assert.deepEqual(layout.resultItems, [{ item: published, index: 2 }]);
});

test('pages shown inline stay visible above the final text, out of the work fold', () => {
  const shown = { kind: 'inline-html', callId: 'call_7', title: 'Latency', html: '<p>chart</p>' } as TimelineItem;
  const timeline: TimelineItem[] = [
    { kind: 'text', content: 'Let me chart it.' },
    {
      kind: 'activity-group',
      steps: [{ kind: 'reasoning', content: 'Gathering numbers.' }],
    },
    shown,
    { kind: 'text', content: 'p95 doubled in eu-west.' },
  ];

  const layout = partitionCompletedTimeline(timeline);

  assert.deepEqual(layout.workItems.map(({ index }) => index), [0, 1]);
  assert.deepEqual(layout.shownItems, [{ item: shown, index: 2 }]);
  assert.deepEqual(layout.finalItem, { item: timeline[3], index: 3 });
  // A turn that did not finish keeps its work in order, but a page it showed stays shown.
  const stopped = partitionCompletedTimeline(timeline, 'stopped');
  assert.deepEqual(stopped.shownItems, [{ item: shown, index: 2 }]);
  assert.ok(stopped.workItems.every(({ item }) => item.kind !== 'inline-html'));
});

test('a shown page keeps its key from the stream through completion and reload', () => {
  const page = { kind: 'inline-html', callId: 'call_7', title: 'Latency', html: '<p>chart</p>' } as TimelineItem;
  const streaming: TimelineItem[] = [{ kind: 'text', content: 'Charting.' }, page];
  const completed: TimelineItem[] = [
    { kind: 'text', content: 'Charting.' },
    page,
    { kind: 'text', content: 'Done.' },
  ];
  // History whose earlier text merged differently puts the page at another index.
  const reloaded: TimelineItem[] = [page];

  const key = timelineItemKey(page, 1);
  assert.equal(key, 'html-call_7');
  assert.equal(timelineItemKey(completed[1]!, 1), key);
  assert.equal(timelineItemKey(reloaded[0]!, 0), key);
  assert.equal(timelineItemKey(streaming[0]!, 0), 'text-0');
});

test('only a real tool call makes a completed timeline eligible for worked disclosure', () => {
  const reasoningOnly: TimelineItem[] = [
    {
      kind: 'activity-group',
      steps: [{ kind: 'reasoning', content: 'Thinking.' }],
    },
    { kind: 'text', content: 'Done.' },
  ];
  const withToolCall: TimelineItem[] = [
    {
      kind: 'activity-group',
      steps: [
        { kind: 'reasoning', content: 'Checking.' },
        {
          kind: 'tool-call',
          item: {
            type: 'tool_call',
            id: 'tool-1',
            name: 'read_file',
            args: '{}',
            state: 'completed',
          },
        },
      ],
    },
    { kind: 'text', content: 'Done.' },
  ];

  assert.equal(hasToolCall(reasoningOnly), false);
  assert.equal(hasToolCall(withToolCall), true);
});

test('assistant work durations pair persisted completion with the preceding user turn', () => {
  const messages: StructuredMessage[] = [
    {
      id: 'user-1',
      role: 'user',
      content: 'Please inspect this.',
      contentParts: [],
      createdAt: '2026-07-17T20:00:00.000Z',
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      content: 'Done.',
      contentParts: [],
      createdAt: '2026-07-17T20:01:23.000Z',
    },
  ];

  assert.equal(buildAssistantWorkDurations(messages).get('assistant-1'), 83_000);
  assert.equal(formatWorkDuration(83_000), '1m 23s');
  assert.equal(formatWorkDuration(9_000), '9s');
  assert.equal(formatWorkDuration(3_723_000), '1h 2m 3s');
});

test("a turn's outcome comes from what the runtime recorded for it", () => {
  assert.equal(turnOutcome(undefined), 'completed');
  assert.equal(turnOutcome('stop'), 'completed');
  assert.equal(turnOutcome('user_stopped'), 'stopped');
  assert.equal(turnOutcome('interrupted'), 'interrupted', 'the app stopped it, not the user');
  assert.equal(turnOutcome('error'), 'failed');
  assert.equal(turnOutcome(null, 'Push rejected'), 'failed', 'an error alone means it failed');
  assert.equal(turnOutcome('length'), 'truncated');
});

test('a turn that did not finish keeps its work in order instead of promoting its last text', () => {
  const timeline: TimelineItem[] = [
    { kind: 'text', content: 'I will run the tests.' },
    { kind: 'activity-group', steps: [{ kind: 'reasoning', content: 'Running.' }] },
    { kind: 'text', content: 'Now let me fix the failure.' },
  ];
  const stopped = partitionCompletedTimeline(timeline, 'stopped');
  assert.equal(stopped.finalItem, null, 'mid-work narration is not an answer');
  assert.deepEqual(stopped.workItems.map(({ index }) => index), [0, 1, 2]);

  // The runtime saves the error as the reply when the turn said nothing;
  // the outcome line says it once.
  const failed = partitionCompletedTimeline([{ kind: 'text', content: 'Push rejected' }], 'failed', 'Push rejected');
  assert.deepEqual(failed.workItems, []);
  assert.equal(failed.finalItem, null);

  // Published results still show as results, and only a failed turn drops
  // text for repeating its error.
  const published = { kind: 'scratch-ref', part: { type: 'scratch_ref' } } as TimelineItem;
  const interrupted = partitionCompletedTimeline([...timeline, published], 'interrupted', 'Now let me fix the failure.');
  assert.equal(interrupted.finalItem, null);
  assert.deepEqual(interrupted.workItems.map(({ index }) => index), [0, 1, 2]);
  assert.deepEqual(interrupted.resultItems, [{ item: published, index: 3 }]);
});

test('a failed turn shows its error on the turn, not again as a status row or banner', () => {
  const user = { id: 'u', role: 'user', content: 'push', contentParts: [] } as StructuredMessage;
  const assistant = { id: 'a', role: 'assistant', content: '', contentParts: [], finishReason: 'error', error: 'Push rejected' } as StructuredMessage;
  const status = { id: 's', role: 'status', content: 'Push rejected', contentParts: [] } as StructuredMessage;
  assert.equal(repeatsTurnError(status, assistant), true);
  assert.equal(repeatsTurnError(status, user), false);
  assert.equal(repeatsTurnError({ ...status, content: 'Another error' }, assistant), false);
  assert.equal(latestTurnError([user, assistant, status]), 'Push rejected');
  assert.equal(latestTurnError([user, assistant, user]), null, 'a newer prompt has no error yet');
});

test('a stopped or failed turn stays open on where it ended and ends on its outcome line', () => {
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(readFileSync(resolve(desktopRoot, `../../packages/localization/renderer/${locale}/chat.json`), 'utf8'));
    for (const key of ['turn_stopped', 'turn_stopped_after', 'turn_interrupted', 'turn_interrupted_after', 'turn_failed', 'turn_failed_after', 'turn_truncated', 'turn_truncated_after', 'turn_stopped_by_you', 'turn_interrupted_note', 'turn_failed_unknown', 'turn_truncated_note', 'turn_resume', 'turn_continue']) {
      assert.ok(strings[key], `${locale}:${key}`);
    }
  }
});

test('only the newest turn that ended early can be resumed, and its pause is not work', () => {
  const user = { id: 'u', role: 'user', content: 'run the tests', contentParts: [] } as StructuredMessage;
  const stopped = { id: 'a', role: 'assistant', content: '', contentParts: [], finishReason: 'user_stopped' } as StructuredMessage;
  assert.equal(latestResumableTurn([user, stopped]), 'a');
  for (const finishReason of ['interrupted', 'length']) {
    assert.equal(latestResumableTurn([user, { ...stopped, finishReason }]), 'a', finishReason);
  }
  assert.equal(latestResumableTurn([user, { ...stopped, finishReason: 'stop' }]), null, 'it finished');
  assert.equal(latestResumableTurn([user, { ...stopped, finishReason: 'error' }]), null, 'a failed turn is retried');
  assert.equal(latestResumableTurn([user, stopped, user]), null, 'a newer prompt follows it');
  assert.equal(latestResumableTurn([user]), null);

  // A resumed turn's work time leaves out the minute it spent stopped.
  const durations = buildAssistantWorkDurations([
    { ...user, createdAt: '2026-10-12T10:00:00.000Z' },
    { ...stopped, finishReason: 'stop', createdAt: '2026-10-12T10:01:30.000Z', pausedMs: 60_000 },
  ]);
  assert.equal(durations.get('a'), 30_000);
});

test('a Worked section starts as its default, or as the reader last left it in that message', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { clearDisclosureMemoryForTests, disclosureKey, rememberDisclosures, useRememberedWorkOpen } = await import(
    '../src/renderer/src/features/chat/components/message-bubble/disclosure-memory.ts'
  );
  const Probe = ({ memoryKey, defaultOpen }: { memoryKey: string | null; defaultOpen: boolean }) => {
    const [open] = useRememberedWorkOpen(memoryKey, defaultOpen);
    return React.createElement('span', null, open ? 'open' : 'folded');
  };
  const render = (memoryKey: string | null, defaultOpen: boolean) =>
    renderToStaticMarkup(React.createElement(Probe, { memoryKey, defaultOpen }));
  clearDisclosureMemoryForTests();
  const key = disclosureKey('ws', 'chat', 'm1');
  assert.equal(render(key, false), '<span>folded</span>', 'a finished turn starts folded');
  assert.equal(render(key, true), '<span>open</span>', 'one that did not finish starts open');
  rememberDisclosures(key, { workOpen: true });
  assert.equal(render(key, false), '<span>open</span>', 'scrolled back into view or revisited, it stays open');
  assert.equal(render(null, false), '<span>folded</span>', 'without a chat nothing is remembered');
  clearDisclosureMemoryForTests();
});
