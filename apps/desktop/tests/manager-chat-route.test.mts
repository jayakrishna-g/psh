import assert from 'node:assert/strict';
import test from 'node:test';
import { chatRoute } from '../src/shared/chat-route.ts';

test('Manager notifications open the dedicated Manager page', () => {
  assert.equal(chatRoute('internal-manager', 'manager_f85ac825d102b9f2d546'), '/manager');
});

test('worker navigation preserves URI encoding', () => {
  assert.equal(chatRoute('workspace/a', 'chat/b'), '/workspace/workspace%2Fa/chat/chat%2Fb');
});
