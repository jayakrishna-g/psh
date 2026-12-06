import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isLlmIdInRegistry,
  resolveDefaultLlmId,
  resolveValidLlmId,
} from '../../src/composer/llm-selection.js';
import type { StoreLlm } from '../../src/core/types.js';

const llms: StoreLlm[] = [
  { llm_id: 'gpt-5.4', display_name: 'GPT 5.4' },
  { llm_id: 'psh-coding', display_name: 'psh Coding' },
  { llm_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' },
];

test('checks whether an llm id exists in the registry', () => {
  assert.equal(isLlmIdInRegistry(llms, 'psh-coding'), true);
  assert.equal(isLlmIdInRegistry(llms, 'missing'), false);
  assert.equal(isLlmIdInRegistry(llms, null), false);
});

test('uses an explicitly preferred model when present', () => {
  assert.equal(resolveDefaultLlmId(llms, 'psh-coding'), 'psh-coding');
  assert.equal(resolveDefaultLlmId(llms), 'gpt-5.4');
  assert.equal(resolveValidLlmId(llms, 'claude-sonnet-5'), 'claude-sonnet-5');
});

test('falls back to the first model when the exact preferred id is absent', () => {
  assert.equal(
    resolveDefaultLlmId([
      { llm_id: 'gpt-5.4', display_name: 'GPT 5.4' },
      { llm_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' },
    ]),
    'gpt-5.4',
  );
});

test('repairs invalid or empty ids to a concrete default', () => {
  assert.equal(resolveValidLlmId(llms, 'claude-sonnet-5'), 'claude-sonnet-5');
  assert.equal(resolveValidLlmId(llms, 'missing'), 'gpt-5.4');
  assert.equal(resolveValidLlmId(llms, null), 'gpt-5.4');
  assert.equal(resolveValidLlmId(llms, null, 'psh-coding'), 'psh-coding');
  assert.equal(resolveValidLlmId([], null), null);
});
