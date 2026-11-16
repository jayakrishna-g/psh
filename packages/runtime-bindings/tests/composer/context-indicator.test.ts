import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChatContextIndicatorModel,
  buildContextIndicatorModel,
  getContextIndicatorDetails,
} from '../../src/composer/context-indicator.js';

test('buildContextIndicatorModel formats shared context-window details', () => {
  const model = buildContextIndicatorModel({
    contextTokens: 72_000,
    limit: 100_000,
    totalTokens: 123_456,
  });

  assert.equal(model?.shortLabel, '72k / 100k');
  assert.equal(model?.exactLabel, '123,456 total tokens consumed');
  assert.equal(model?.contextLabel, 'Active context: 72,000 / 100,000 tokens');
  assert.equal(model?.percentLabel, '72% of context window used');
  assert.equal(model?.tone, 'warning');
  assert.equal(model?.willCompact, null);
});

test('buildChatContextIndicatorModel prefers the explicitly selected model window', () => {
  const model = buildChatContextIndicatorModel({
    chat: {
      composer_preferences: {
        mode: 'builder',
        llm_id: 'gpt-main',
        extra_tool_server_ids: [],
      },
      cumulative_usage: {
        input_tokens: 100_000,
        output_tokens: 23_456,
        total_tokens: 123_456,
      },
      context_tokens_estimate: 72_000,
    },
    resolved: {
      composer_preferences: {
        mode: 'builder',
        llm_id: 'gpt-main',
        extra_tool_server_ids: [],
      },
      default_llm_id: 'default-large',
      default_llm: {
        llm_id: 'default-large',
        display_name: 'Default Large',
        context_length: 200_000,
      },
      selected_llm_id: 'gpt-main',
      selected_llm: null,
      extra_tool_servers: [],
      effective_model_name: 'gpt-main',
      request_params: {},
    },
    llms: [
      {
        llm_id: 'gpt-main',
        display_name: 'GPT Main',
        context_length: 100_000,
      },
    ],
  });

  assert.equal(model?.shortLabel, '72k / 100k');
  assert.equal(model?.tone, 'warning');
});

test('buildChatContextIndicatorModel prefers live runtime context usage', () => {
  const model = buildChatContextIndicatorModel({
    chat: {
      composer_preferences: {
        mode: 'builder',
        llm_id: 'gpt-main',
        extra_tool_server_ids: [],
      },
      cumulative_usage: {
        input_tokens: 100_000,
        output_tokens: 23_456,
        total_tokens: 123_456,
      },
      context_tokens_estimate: 72_000,
    },
    usage: {
      input_tokens: 101_000,
      output_tokens: 24_000,
      total_tokens: 125_000,
      context_tokens: 86_000,
      context_window: 120_000,
      will_compact: true,
    },
  });

  assert.equal(model?.shortLabel, '86k / 120k');
  assert.equal(model?.exactLabel, '125,000 total tokens consumed');
  assert.equal(model?.contextLabel, 'Active context: 86,000 / 120,000 tokens');
  assert.equal(model?.percentLabel, '72% of context window used');
  assert.equal(model?.tone, 'warning');
  assert.equal(model?.willCompact, true);
});

test('getContextIndicatorDetails keeps Desktop-compatible label semantics', () => {
  assert.deepEqual(getContextIndicatorDetails(950, null, null, 1200), {
    shortLabel: '950',
    exactLabel: '1,200 total tokens consumed',
    contextLabel: 'Active context: 950 tokens',
    percentLabel: null,
    ariaLabel: 'Token consumption: 1,200 total tokens consumed; Active context: 950 tokens',
  });
});
