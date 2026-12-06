import test from 'node:test';
import assert from 'node:assert/strict';

import type { StructuredMessage } from 'cairnly-runtime-bindings';

import {
  advanceTranscript,
  finalizeTranscript,
  createTranscriptState,
  type TranscriptState,
} from '../src/transcript.js';

/**
 * A long turn: 40 settled tool calls, each followed by a short note, then the
 * closing summary. This is the shape that broke the CLI — one assistant
 * message with dozens of parts, all rendered in the live block.
 */
function longTurn(closingSummary: string): StructuredMessage {
  const parts: StructuredMessage['contentParts'] = [];
  for (let index = 0; index < 40; index += 1) {
    parts.push({ type: 'reasoning', content: `thinking about step ${String(index)}` });
    parts.push({ type: 'text', content: `step ${String(index)} done` });
    parts.push({ type: 'tool_call', id: `tc-${String(index)}`, name: 'execute', args: '{}', state: 'completed' });
  }
  parts.push({ type: 'text', content: closingSummary });
  return { id: 'assistant-1', role: 'assistant', content: '', contentParts: parts };
}

function chat(...messages: StructuredMessage[]): StructuredMessage[] {
  return messages;
}

/** Every line that will ever appear on screen, in order: frozen + live. */
function visibleLines(state: TranscriptState): string[] {
  return [...state.frozen.flatMap((item) => item.block.lines.map((line) => line.text)),
    ...(state.live ? state.live.lines.map((line) => line.text) : [])];
}

function step(state: TranscriptState, messages: StructuredMessage[]): TranscriptState {
  return advanceTranscript(state, messages);
}

test('a fresh transcript has nothing frozen and no live block', () => {
  const state = createTranscriptState();
  assert.deepEqual(state.frozen, []);
  assert.equal(state.live, null);
});

test('a long streaming turn never builds a viewport-tall live block', () => {
  let state = createTranscriptState();
  const message = longTurn('the closing summary');
  const total = message.contentParts.length;
  let tallest = 0;

  for (let count = 1; count <= total; count += 1) {
    const partial: StructuredMessage = { ...message, contentParts: message.contentParts.slice(0, count) };
    state = step(state, chat({ id: 'user-1', role: 'user', content: 'go', contentParts: [] }, partial));
    tallest = Math.max(tallest, state.live ? state.live.lines.length : 0);
  }

  // The composer and status bar need room too: a live block as tall as the
  // terminal is exactly what made Ink clear the screen (and its scrollback).
  assert.ok(
    tallest <= 8,
    `tallest live block was ${String(tallest)} lines; the old single-block rendering reached ~80`,
  );
});

test('frozen segments are never re-rendered, so the summary is printed once', () => {
  let state = createTranscriptState();
  const message = longTurn('UNIQUE CLOSING SUMMARY');
  const total = message.contentParts.length;

  for (let count = 1; count <= total; count += 1) {
    const partial: StructuredMessage = { ...message, contentParts: message.contentParts.slice(0, count) };
    state = step(state, chat({ id: 'user-1', role: 'user', content: 'go', contentParts: [] }, partial));
  }

  const lines = visibleLines(state);
  const occurrences = lines.filter((line) => line.includes('UNIQUE CLOSING SUMMARY')).length;
  assert.equal(occurrences, 1, 'the closing summary must appear exactly once on screen');
});

test('every part of a finished turn reaches the frozen transcript exactly once', () => {
  let state = createTranscriptState();
  const message = longTurn('closing summary');
  const total = message.contentParts.length;

  for (let count = 1; count <= total; count += 1) {
    const partial: StructuredMessage = { ...message, contentParts: message.contentParts.slice(0, count) };
    state = step(state, chat({ id: 'user-1', role: 'user', content: 'go', contentParts: [] }, partial));
  }

  const lines = visibleLines(state);
  for (let index = 0; index < 40; index += 1) {
    const seen = lines.filter((line) => line.trim() === `step ${String(index)} done`).length;
    assert.equal(seen, 1, `step ${String(index)} must appear exactly once`);
  }
  assert.ok(lines.some((line) => line.includes('closing summary')));
});

test('the live block holds only the text still being written', () => {
  let state = createTranscriptState();
  const message = longTurn('writing the summary now');

  state = step(state, chat({ id: 'user-1', role: 'user', content: 'go', contentParts: [] }, message));

  // 40 settled calls are frozen; the live block is the trailing text only.
  const liveText = state.live ? state.live.lines.map((line) => line.text).join('\n') : '';
  assert.ok(liveText.includes('writing the summary now'));
  assert.ok(!liveText.includes('step 0 done'), 'settled work must not stay in the live block');
});

test('a reload collapses the whole chat into the frozen transcript', () => {
  const message = longTurn('closing summary');

  // A reloaded record is finished: the runtime stores its finish_reason.
  const persisted: StructuredMessage = { ...message, finishReason: 'stop' };
  const reloaded = advanceTranscript(createTranscriptState(), [persisted]);
  assert.equal(reloaded.live, null);
  const lines = visibleLines(reloaded);
  assert.equal(lines.filter((line) => line.includes('closing summary')).length, 1);
  assert.equal(lines.filter((line) => line.trim() === 'step 0 done').length, 1);
});

test('deltas that only extend the streamed text do not re-freeze or duplicate', () => {
  let state = createTranscriptState();
  const user: StructuredMessage = { id: 'user-1', role: 'user', content: 'go', contentParts: [] };
  const base: StructuredMessage = {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    contentParts: [{ type: 'tool_call', id: 'tc-1', name: 'execute', args: '{}', state: 'completed' }],
  };

  state = step(state, chat(user, base));
  const frozenAfterFirst = state.frozen.length;

  const withText: StructuredMessage = { ...base, contentParts: [...base.contentParts, { type: 'text', content: 'answer' }] };
  state = step(state, chat(user, withText));
  const withMore: StructuredMessage = { ...base, contentParts: [...base.contentParts, { type: 'text', content: 'answer, continued' }] };
  state = step(state, chat(user, withMore));

  assert.equal(state.frozen.length, frozenAfterFirst, 'frozen segments must not grow for text-only deltas');
  assert.equal(visibleLines(state).filter((line) => line.includes('answer')).length, 1);
});

test('finalizing a streamed turn prints the closing summary exactly once', () => {
  let state = createTranscriptState();
  const message = longTurn('UNIQUE CLOSING SUMMARY');
  const total = message.contentParts.length;
  const user: StructuredMessage = { id: 'user-1', role: 'user', content: 'go', contentParts: [] };

  // Stream it to the end, then finish the turn the way streamTurn does.
  for (let count = 1; count <= total; count += 1) {
    const partial: StructuredMessage = { ...message, contentParts: message.contentParts.slice(0, count) };
    state = step(state, chat(user, partial));
  }
  const done: StructuredMessage = { ...message, finishReason: 'stop' };
  state = finalizeTranscript(state, chat(user, done));

  assert.equal(state.live, null, 'a finished turn leaves nothing live');
  const lines = visibleLines(state);
  assert.equal(lines.filter((line) => line.includes('UNIQUE CLOSING SUMMARY')).length, 1);
  assert.equal(lines.filter((line) => line.trim() === 'step 7 done').length, 1);
});

test('finalizing twice does not print the transcript again', () => {
  let state = createTranscriptState();
  const user: StructuredMessage = { id: 'user-1', role: 'user', content: 'go', contentParts: [] };
  const done: StructuredMessage = { ...longTurn('closing summary'), finishReason: 'stop' };

  state = finalizeTranscript(state, chat(user, done));
  const afterFirst = visibleLines(state).length;
  state = finalizeTranscript(state, chat(user, done));

  assert.equal(visibleLines(state).length, afterFirst);
  assert.equal(visibleLines(state).filter((line) => line.includes('closing summary')).length, 1);
});
