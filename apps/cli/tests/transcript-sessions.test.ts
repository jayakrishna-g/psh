import test from 'node:test';
import assert from 'node:assert/strict';

import type { StructuredMessage } from 'cairnly-runtime-bindings';

import {
  advanceTranscript,
  createTranscriptState,
  finalizeTranscript,
} from '../src/transcript.js';

function visibleLines(state: ReturnType<typeof createTranscriptState>): string[] {
  return [...state.frozen.flatMap((item) => item.block.lines.map((line) => line.text)),
    ...(state.live ? state.live.lines.map((line) => line.text) : [])];
}

function turnText(tag: string): StructuredMessage {
  return {
    id: `assistant-${tag}`,
    role: 'assistant',
    content: '',
    contentParts: [
      { type: 'text', content: `note ${tag}` },
      { type: 'tool_call', id: `tc-${tag}`, name: 'execute', args: '{}', state: 'completed' },
      { type: 'text', content: `SUMMARY-${tag}` },
    ],
  };
}

test('reloading a finished turn under its committed id does not print it twice', () => {
  // While streaming the message carries a local id; after the turn the CLI
  // reloads the chat and the record arrives with its committed id.
  let state = createTranscriptState();
  const user: StructuredMessage = { id: 'user-1', role: 'user', content: 'go', contentParts: [] };
  const streamed = turnText('1');

  state = advanceTranscript(state, [user, streamed]);
  state = finalizeTranscript(state, [user, streamed]);

  const reloaded: StructuredMessage = { ...turnText('1'), id: 'msg_committed_1', finishReason: 'stop' };
  state = finalizeTranscript(state, [user, reloaded]);

  const lines = visibleLines(state);
  assert.equal(lines.filter((line) => line.includes('SUMMARY-1')).length, 1);
  assert.equal(lines.filter((line) => line.includes('note 1')).length, 1);
});

test('a new chat prints its own messages even at the same positions', () => {
  let state = createTranscriptState();
  const user: StructuredMessage = { id: 'user-a', role: 'user', content: 'first chat', contentParts: [] };

  state = finalizeTranscript(state, [user, { ...turnText('a'), finishReason: 'stop' }], { sessionKey: 'chat-a' });

  const otherUser: StructuredMessage = { id: 'user-b', role: 'user', content: 'second chat', contentParts: [] };
  state = finalizeTranscript(state, [otherUser, { ...turnText('b'), finishReason: 'stop' }], { sessionKey: 'chat-b' });

  const lines = visibleLines(state);
  assert.ok(lines.some((line) => line.includes('SUMMARY-b')), 'the new chat must be printed');
  assert.ok(lines.some((line) => line.includes('second chat')));
  // The previous chat stays on screen (no rewind), but must not be reprinted.
  assert.equal(lines.filter((line) => line.includes('first chat')).length, 1);
});

test('returning to a chat already printed does not append it again', () => {
  let state = createTranscriptState();
  const user: StructuredMessage = { id: 'user-a', role: 'user', content: 'first chat', contentParts: [] };
  const done = { ...turnText('a'), finishReason: 'stop' };

  state = finalizeTranscript(state, [user, done], { sessionKey: 'chat-a' });
  state = finalizeTranscript(state, [{ id: 'user-b', role: 'user', content: 'second chat', contentParts: [] }], { sessionKey: 'chat-b' });
  const afterSwitch = visibleLines(state).length;
  state = finalizeTranscript(state, [user, done], { sessionKey: 'chat-a' });

  assert.equal(visibleLines(state).length, afterSwitch);
});
