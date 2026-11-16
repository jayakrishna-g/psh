import assert from 'node:assert/strict';
import test from 'node:test';

import {
  messageFromActionError,
  resolveUpdaterDisplayState,
} from '../src/renderer/src/features/issues/update-display-state.ts';

test('update display state lets local action errors override stale IPC status', () => {
  const display = resolveUpdaterDisplayState({
    status: 'ready',
    ipcError: null,
    actionError: new Error('quitAndInstall failed'),
  });

  assert.deepEqual(display, {
    status: 'error',
    error: 'quitAndInstall failed',
  });
});

test('update display state preserves authoritative IPC errors without action error', () => {
  const display = resolveUpdaterDisplayState({
    status: 'error',
    ipcError: 'Update check failed',
    actionError: null,
  });

  assert.deepEqual(display, {
    status: 'error',
    error: 'Update check failed',
  });
});

test('update action error messages are bounded for non-Error rejections', () => {
  assert.equal(messageFromActionError('raw rejection'), 'Operation failed');
  assert.equal(messageFromActionError(null), null);
});
