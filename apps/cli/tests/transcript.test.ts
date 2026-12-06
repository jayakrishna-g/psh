import test from 'node:test';
import assert from 'node:assert/strict';

import type { ContentPart, StructuredMessage } from 'cairnly-runtime-bindings';

import { settledPartCount } from '../src/timeline.js';

function assistant(parts: ContentPart[], extra: Partial<StructuredMessage> = {}): StructuredMessage {
  return {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    contentParts: parts,
    ...extra,
  };
}

function text(value: string): ContentPart {
  return { type: 'text', content: value };
}

function toolCall(state: 'started' | 'running' | 'completed' | 'error' | 'aborted'): ContentPart {
  return { type: 'tool_call', id: `tc-${state}`, name: 'execute', args: '{}', state };
}

test('settledPartCount keeps the streaming text part live', () => {
  assert.equal(settledPartCount([text('partial answer')]), 0);
});

test('settledPartCount treats a finished tool call as settled', () => {
  assert.equal(settledPartCount([toolCall('completed')]), 1);
});

test('settledPartCount keeps an in-flight tool call live', () => {
  assert.equal(settledPartCount([toolCall('started')]), 0);
  assert.equal(settledPartCount([toolCall('running')]), 0);
});

test('settledPartCount stops at the first unfinished part', () => {
  // text -> completed call -> running call: only the first two can be frozen.
  assert.equal(settledPartCount([text('a'), toolCall('completed'), toolCall('running')]), 2);
});

test('settledPartCount freezes every part that precedes the streaming text', () => {
  assert.equal(settledPartCount([text('first'), toolCall('completed'), text('still typing')]), 2);
});

test('settledPartCount keeps a pending elicitation live and freezes a resolved one', () => {
  const pending: ContentPart = {
    type: 'elicitation',
    id: 'e1',
    serverAlias: 'calendar',
    mode: 'form',
    message: 'Pick a time',
    state: 'pending',
  };
  assert.equal(settledPartCount([pending]), 0);
  assert.equal(settledPartCount([{ ...pending, state: 'accepted' }]), 1);
});

test('settledPartCount is zero for a message with no parts', () => {
  assert.equal(settledPartCount([]), 0);
  assert.equal(settledPartCount(assistant([]).contentParts), 0);
});
