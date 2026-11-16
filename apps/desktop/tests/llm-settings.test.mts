import assert from 'node:assert/strict';
import test from 'node:test';
import { customLlmProvidersEnabled } from '../src/main/config/llm-providers.ts';

test('custom providers require explicit Desktop host environment opt-in', () => {
  for (const value of [undefined, '', 'false', '0', 'yes']) {
    assert.equal(customLlmProvidersEnabled({ ZOD_ENABLE_CUSTOM_LLM_PROVIDERS: value }), false);
  }
  for (const value of ['true', '1', 'TRUE', ' true ']) {
    assert.equal(customLlmProvidersEnabled({ ZOD_ENABLE_CUSTOM_LLM_PROVIDERS: value }), true);
  }
});
