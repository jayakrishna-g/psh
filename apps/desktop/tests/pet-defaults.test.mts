import assert from 'node:assert/strict';
import test from 'node:test';
import * as preferences from '../src/renderer/src/features/settings/lib/permission-mode.ts';

test('new Pet chats inherit configured model and auto mode, without changing existing overrides', () => {
  assert.equal(typeof preferences.petComposerPreferences, 'function');
  const empty = { mode: null, llm_id: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [] };
  assert.deepEqual(preferences.petComposerPreferences(empty, { mode: 'auto', llmId: 'chosen-model' }), {
    ...empty, mode: 'edit', auto_mode: true, llm_id: 'chosen-model',
  });
  const explicit = { ...empty, mode: 'plan', auto_mode: false, llm_id: 'chat-model', thinking_level: 'high' };
  assert.deepEqual(preferences.petComposerPreferences(explicit, { mode: 'dangerous-edit', llmId: 'default-model' }), explicit);
});
