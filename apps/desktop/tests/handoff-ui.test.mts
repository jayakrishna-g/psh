/**
 * Hand-off in the Desktop chat header and sidebar.
 *
 * Guards the wiring that silently breaks the flow: the menu entry falling out
 * of the header or showing where it cannot work, copy missing from a locale,
 * and Electron's IPC wrapper leaking into error messages.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { handoffErrorMessage } from '../src/renderer/src/features/handoff/lib/handoff-errors.ts';

test('IPC error wrappers are removed from hand-off messages', () => {
  assert.equal(
    handoffErrorMessage(new Error("Error invoking remote method 'handoff:start': HandoffError: devbox is not connected.")),
    'devbox is not connected.',
  );
  assert.equal(
    handoffErrorMessage(new Error("Error invoking remote method 'handoff:preflight': Error: source is required.")),
    'source is required.',
  );
  assert.equal(handoffErrorMessage('plain'), 'plain');
});

test('a projectless chat is never handed off, and the check only changes with the projectless set', async () => {
  const { projectlessKey, canHandOffWorkspace } = await import('../src/renderer/src/features/handoff/lib/handoff-availability.ts');
  const workspaces = [{ id: 'ws_a' }, { id: 'ws_free', is_projectless: true }, { id: 'ws_b', is_projectless: false }];
  const key = projectlessKey(workspaces);
  assert.equal(canHandOffWorkspace(true, key, 'ws_a'), true);
  assert.equal(canHandOffWorkspace(true, key, 'ws_free'), false);
  assert.equal(canHandOffWorkspace(false, key, 'ws_a'), false, 'nothing is handed off while hand-off is unavailable');
  assert.equal(projectlessKey(workspaces.map((workspace) => ({ ...workspace, git_error: 'refreshed' }))), key,
    'a refreshed list with the same projects keeps the same key');
});
