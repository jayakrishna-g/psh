import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSubmittedPrompt } from '../src/prompt.js';

test('normalizeSubmittedPrompt trims prompt text without treating slash-prefixed input as a command', () => {
  assert.equal(normalizeSubmittedPrompt('  hello world  '), 'hello world');
  assert.equal(normalizeSubmittedPrompt('  /help  '), '/help');
  assert.equal(normalizeSubmittedPrompt('   '), null);
});
