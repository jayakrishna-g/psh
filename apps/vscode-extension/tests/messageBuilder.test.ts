import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { RuntimeStreamEvent, ChatMessageRecord } from 'cairnly-runtime-bindings';

import { MessageBuilder, resetIdCounter, restoreFromRecords } from '../src/messageBuilder.js';

describe('MessageBuilder converts stream events to structured messages', () => {
  it('builds user and assistant messages from text_delta events', () => {
    resetIdCounter();
    const builder = new MessageBuilder();

    builder.addUserMessage('Hello');
    builder.applyEvent({ type: 'text_delta', text: 'Hi ' });
    builder.applyEvent({ type: 'text_delta', text: 'there!' });

    const messages = builder.getMessages();
    assert.equal(messages.length, 2);

    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].content, 'Hello');
    assert.equal(messages[0].contentParts.length, 1);
    assert.equal(messages[0].contentParts[0].type, 'text');

    assert.equal(messages[1].role, 'assistant');
    assert.equal(messages[1].content, 'Hi there!');
    assert.equal(messages[1].contentParts.length, 1);
    assert.equal(messages[1].contentParts[0].type, 'text');
    assert.equal(messages[1].contentParts[0].type === 'text' && messages[1].contentParts[0].content, 'Hi there!');
  });

  it('handles tool_call and tool_result events', () => {
    resetIdCounter();
    const builder = new MessageBuilder();

    builder.addUserMessage('What is the weather?');
    builder.applyEvent({ type: 'text_delta', text: 'Let me check. ' });
    builder.applyEvent({ type: 'tool_call', call_id: 'tc-1', name: 'get_weather', arguments: '' });
    builder.applyEvent({ type: 'tool_call_args_delta', call_id: 'tc-1', arguments: '{"city":"NYC"}' });
    builder.applyEvent({ type: 'tool_result', call_id: 'tc-1', name: 'get_weather', output: 'Sunny, 72F' });
    builder.applyEvent({ type: 'text_delta', text: 'It is sunny!' });

    const messages = builder.getMessages();
    assert.equal(messages.length, 2);

    const assistant = messages[1];
    assert.equal(assistant.role, 'assistant');
    assert.equal(assistant.contentParts.length, 3); // text, tool_call with merged result, text

    const textPart = assistant.contentParts[0];
    assert.equal(textPart.type, 'text');

    const toolCallPart = assistant.contentParts[1];
    assert.equal(toolCallPart.type, 'tool_call');
    if (toolCallPart.type === 'tool_call') {
      assert.equal(toolCallPart.name, 'get_weather');
      assert.equal(toolCallPart.state, 'completed');
      assert.equal(toolCallPart.args, '{"city":"NYC"}');
      assert.equal(toolCallPart.output, 'Sunny, 72F');
    }

    const lastText = assistant.contentParts[2];
    assert.equal(lastText.type, 'text');
    if (lastText.type === 'text') {
      assert.equal(lastText.content, 'It is sunny!');
    }
  });

  it('handles reasoning deltas as their own assistant content part', () => {
    resetIdCounter();
    const builder = new MessageBuilder();

    builder.addUserMessage('Think first');
    builder.applyEvent({ type: 'reasoning_delta', text: 'Inspecting the request' });
    builder.applyEvent({ type: 'text_delta', text: 'Done.' });

    const assistant = builder.getMessages()[1];
    assert.equal(assistant.contentParts.length, 2);
    assert.equal(assistant.contentParts[0].type, 'reasoning');
    if (assistant.contentParts[0].type === 'reasoning') {
      assert.equal(assistant.contentParts[0].content, 'Inspecting the request');
    }
  });

  it('handles tool_error events', () => {
    resetIdCounter();
    const builder = new MessageBuilder();

    builder.addUserMessage('Do something');
    builder.applyEvent({ type: 'tool_call', call_id: 'tc-2', name: 'fail_tool', arguments: '' });
    builder.applyEvent({ type: 'tool_error', call_id: 'tc-2', name: 'fail_tool', error: 'Connection timeout' });

    const messages = builder.getMessages();
    const assistant = messages[1];
    const toolCallPart = assistant.contentParts.find((p) => p.type === 'tool_call');
    assert.ok(toolCallPart);
    if (toolCallPart?.type === 'tool_call') {
      assert.equal(toolCallPart.state, 'error');
      assert.equal(toolCallPart.output, 'Connection timeout');
      assert.equal(toolCallPart.isError, true);
    }

    const toolResultPart = assistant.contentParts.find((p) => p.type === 'tool_result');
    assert.equal(toolResultPart, undefined);
  });

  it('handles error event as a standalone message', () => {
    resetIdCounter();
    const builder = new MessageBuilder();

    builder.addUserMessage('Hello');
    builder.applyEvent({ type: 'error', error: 'Server error' });

    const messages = builder.getMessages();
    assert.equal(messages.length, 2);
    assert.equal(messages[1].role, 'status');
    assert.equal(messages[1].content, 'Server error');
  });

  it('ignores status events so transient runtime chatter does not enter the transcript', () => {
    resetIdCounter();
    const builder = new MessageBuilder();

    builder.applyEvent({ type: 'status', message: 'Booting agent...' });

    const messages = builder.getMessages();
    assert.equal(messages.length, 0);
  });

  it('reset clears messages and loads new ones', () => {
    resetIdCounter();
    const builder = new MessageBuilder();

    builder.addUserMessage('Old message');
    assert.equal(builder.getMessages().length, 1);

    builder.reset([{
      id: 'restored-1',
      role: 'user',
      content: 'Restored message',
      contentParts: [{ type: 'text', content: 'Restored message' }],
    }]);

    assert.equal(builder.getMessages().length, 1);
    assert.equal(builder.getMessages()[0].content, 'Restored message');
  });
});

describe('restoreFromRecords converts ChatMessageRecord to StructuredMessage', () => {
  it('converts user and assistant records', () => {
    resetIdCounter();
    const records: ChatMessageRecord[] = [
      {
        message_id: 'msg-1',
        chat_id: 'chat-1',
        role: 'user',
        content: 'Hello',
        metadata: {},
        variant_count: 1,
      },
      {
        message_id: 'msg-2',
        chat_id: 'chat-1',
        role: 'assistant',
        content: 'Hi there!',
        metadata: {},
        variant_count: 1,
        model_name: 'gpt-4',
      },
    ];

    const messages = restoreFromRecords(records);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].content, 'Hello');
    assert.equal(messages[0].messageId, 'msg-1');

    assert.equal(messages[1].role, 'assistant');
    assert.equal(messages[1].content, 'Hi there!');
    assert.equal(messages[1].modelName, 'gpt-4');
  });

  it('uses content_parts when available', () => {
    resetIdCounter();
    const records: ChatMessageRecord[] = [
      {
        message_id: 'msg-3',
        chat_id: 'chat-1',
        role: 'assistant',
        content: 'Full response text',
        metadata: {},
        variant_count: 1,
        content_parts: [
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'tc-1', name: 'search', input: '{"q":"test"}' },
          { type: 'tool_result', tool_use_id: 'tc-1', name: 'search', content: 'Found 3 results' },
          { type: 'text', text: 'Here are the results.' },
        ],
      },
    ];

    const messages = restoreFromRecords(records);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].contentParts.length, 3);
    assert.equal(messages[0].contentParts[0].type, 'text');
    assert.equal(messages[0].contentParts[1].type, 'tool_call');
    if (messages[0].contentParts[1].type === 'tool_call') {
      assert.equal(messages[0].contentParts[1].output, 'Found 3 results');
    }
    assert.equal(messages[0].contentParts[2].type, 'text');
  });

  it('skips empty user messages', () => {
    resetIdCounter();
    const records: ChatMessageRecord[] = [
      {
        message_id: 'msg-4',
        chat_id: 'chat-1',
        role: 'user',
        content: '',
        metadata: {},
        variant_count: 1,
      },
      {
        message_id: 'msg-5',
        chat_id: 'chat-1',
        role: 'user',
        content: '  ',
        metadata: {},
        variant_count: 1,
      },
    ];

    const messages = restoreFromRecords(records);
    assert.equal(messages.length, 0);
  });
});
