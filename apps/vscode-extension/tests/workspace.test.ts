import test from 'node:test';
import assert from 'node:assert/strict';

import { resolvePreferredWorkspaceFolder } from '../src/workspace.js';

test('resolvePreferredWorkspaceFolder prefers the active workspace and falls back to the first folder', () => {
  assert.equal(resolvePreferredWorkspaceFolder(['a', 'b'], 'b'), 'b');
  assert.equal(resolvePreferredWorkspaceFolder(['a', 'b'], null), 'a');
  assert.equal(resolvePreferredWorkspaceFolder(undefined, null), null);
});
