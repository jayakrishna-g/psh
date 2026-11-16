import assert from 'node:assert/strict';
import test from 'node:test';
import { isCoordinatorProgressMessage } from '../src/renderer/src/features/manager/coordinator-progress-message.ts';

test('progress messages are recognized by durable submission identity after wording changes', () => {
  assert.equal(isCoordinatorProgressMessage({ role: 'user', content: 'Completely different wording',
    metadata: { submission_id: 'sub_manager_check_new' } }), true);
  assert.equal(isCoordinatorProgressMessage({ role: 'user', content: 'Progress check. Use read-only management tools',
    metadata: { submission_id: 'sub_user_normal' } }), false);
  assert.equal(isCoordinatorProgressMessage({ role: 'assistant', content: 'Progress reply',
    metadata: { submission_id: 'sub_manager_check_new' } }), false);
  assert.equal(isCoordinatorProgressMessage({ role: 'user', content: 'Retried progress check',
    metadata: { submission_id: 'sub_new_retry', manager_observation_only: true } }), true);
  assert.equal(isCoordinatorProgressMessage({ role: 'user', content: 'Normal request',
    metadata: { submission_id: 'sub_new_retry', manager_observation_only: false } }), false);
});
