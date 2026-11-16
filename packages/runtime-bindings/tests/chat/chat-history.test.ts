import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WORKSPACE_HISTORY_PAGE_SIZE,
  coerceWorkspaceHistoryLimit,
  nextWorkspaceHistoryLimit,
} from '../../src/chat/chat-history.js';

test('workspace history limit helpers keep chat pagination bounded and incremental', () => {
  assert.equal(WORKSPACE_HISTORY_PAGE_SIZE, 40);
  assert.equal(coerceWorkspaceHistoryLimit(12.8), 12);
  assert.equal(coerceWorkspaceHistoryLimit(0), 1);
  assert.equal(coerceWorkspaceHistoryLimit(Number.NaN, 20), 20);
  assert.equal(coerceWorkspaceHistoryLimit('40', 20), 20);
  assert.equal(nextWorkspaceHistoryLimit(40), 80);
  assert.equal(nextWorkspaceHistoryLimit(5, 5), 10);
});
