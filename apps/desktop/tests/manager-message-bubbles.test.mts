import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ContentPart, StructuredMessage } from 'cairnly-runtime-bindings/structured';
import { recordToStructuredMessage } from 'cairnly-runtime-bindings/structured';
import { managerUserMessage } from '../src/renderer/src/features/manager/manager-message-data.ts';

const require = createRequire(import.meta.url);
const { MessageBubble } = require('./fixtures/message-bubble-harness.cjs');
const displayed = (message: string, id = 'display-1'): ContentPart => ({
  type: 'tool_call', id, name: 'show_user_message', args: JSON.stringify({ message }),
  state: 'completed', output: JSON.stringify({ kind: 'manager_user_message', message }),
});
const reply = (parts: ContentPart[], content = 'Internal completion.'): StructuredMessage => ({
  id: 'reply-1', role: 'assistant', content, contentParts: parts,
});
const render = (message: StructuredMessage, extra: Record<string, unknown> = {}) => renderToStaticMarkup(
  React.createElement(MessageBubble, { workspaceId: 'manager-workspace', message, isStreaming: false,
    managementOnly: true, ...extra }),
);

test('the character budget accepts Unicode messages allowed by the Runtime', () => {
  assert.ok(managerUserMessage(displayed('😀'.repeat(12_000))));
  assert.equal(managerUserMessage(displayed('😀'.repeat(12_001))), null);
});

test('successful display calls become distinct message bubbles without internal completion text', () => {
  const html = render(reply([displayed('I checked your active work.'), displayed('The tests passed.', 'display-2'),
    { type: 'text', content: 'Internal completion.' }]));
  assert.match(html, /I checked your active work\./);
  assert.match(html, /The tests passed\./);
  assert.doesNotMatch(html, /Internal completion\./);
  assert.equal((html.match(/data-manager-user-message=/g) ?? []).length, 2);
  assert.match(html, /data-variant="muted"/);
});

test('legacy replies remain readable as bubbles and ordinary chats keep their current renderer', () => {
  assert.match(render(reply([{ type: 'text', content: 'Previous Manager answer.' }], 'Previous Manager answer.')),
    /Previous Manager answer\./);
  const regular = render(reply([displayed('Tool-only display')], 'Regular answer.'), { managementOnly: false });
  assert.match(regular, /Regular answer\./);
  assert.doesNotMatch(regular, /data-manager-user-message=/);
});

test('partial, failed and malformed calls cannot publish a user message', () => {
  for (const part of [
    { ...displayed('Not delivered'), state: 'running' },
    { ...displayed('Not delivered'), state: 'error', isError: true },
    { ...displayed('Not delivered'), output: '{"message":"Not delivered"}' },
  ] as ContentPart[]) {
    const html = render(reply([part], 'Still working.'));
    assert.doesNotMatch(html, /data-manager-user-message="display-1"/);
    assert.match(html, /Still working\./);
  }
});

test('live and reloaded messages have the same stable display identity', () => {
  const message = reply([displayed('An update that survives reconnect.')]);
  const live = render(message, { isStreaming: true });
  const saved = render(JSON.parse(JSON.stringify(message)));
  for (const html of [live, saved]) {
    assert.match(html, /data-manager-user-message="display-1"/);
    assert.match(html, /An update that survives reconnect\./);
  }
});

test('the real history decoder joins persisted calls and separate results before showing a bubble', () => {
  const message = 'A saved display message.';
  const decoded = recordToStructuredMessage({ message_id: 'saved-reply', chat_id: 'manager_test',
    role: 'assistant', content: 'Internal completion.', metadata: {}, created_at: '2026-10-29T00:00:00Z',
    content_parts: [
      { type: 'tool-call', toolCallId: 'saved-display', toolName: 'show_user_message', args: JSON.stringify({ message }) },
      { type: 'tool-result', toolCallId: 'saved-display', result: JSON.stringify({ kind: 'manager_user_message', message }) },
      { type: 'text', text: 'Internal completion.' },
    ],
  });
  const html = render(decoded);
  assert.match(html, /data-manager-user-message="saved-display"/);
  assert.match(html, /A saved display message\./);
  assert.doesNotMatch(html, /Internal completion\./);
});
