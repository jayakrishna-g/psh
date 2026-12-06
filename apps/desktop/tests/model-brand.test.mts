import assert from 'node:assert/strict';
import test from 'node:test';
import { modelBrand } from '../src/renderer/src/features/chat/components/model-brand.ts';

test('models retain a recognizable icon when legacy catalogs omit provider metadata', () => {
  assert.equal(modelBrand({ llm_id: 'cairnly-coding' }), null);
  assert.equal(modelBrand(null, 'cairnly-claude-sonnet'), 'anthropic');
  assert.equal(modelBrand({ llm_id: 'gateway', model_name: 'anthropic/claude-sonnet-4.5', provider_kind: 'openrouter' }), 'anthropic');
  assert.equal(modelBrand({ llm_id: 'custom', provider_kind: 'openai' }), 'openai');
  assert.equal(modelBrand({ llm_id: 'custom', display_name: 'My Claude proxy', provider_kind: 'openai_compatible' }), 'cloud');
  assert.equal(modelBrand({ llm_id: 'custom' }), null);
});
