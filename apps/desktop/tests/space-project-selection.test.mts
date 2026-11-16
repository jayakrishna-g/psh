import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveSpaceWorkspaceId } from '../src/shared/space-types.ts';

test('New Chat ignores highlighted and focused projects belonging to another Space', () => {
  const space = { workspaceIds: ['remote-a', 'remote-b'], lastActiveWorkspaceId: 'remote-b' };
  assert.equal(resolveSpaceWorkspaceId(space, 'local-a', 'local-b'), 'remote-b');
  assert.equal(resolveSpaceWorkspaceId(space, 'remote-a', 'local-b'), 'remote-a');
  assert.equal(resolveSpaceWorkspaceId(space, null, 'remote-a'), 'remote-a');
});

test('an empty Space never restores another Space from stale history', () => {
  assert.equal(resolveSpaceWorkspaceId({ workspaceIds: [], lastActiveWorkspaceId: 'old-project' }, 'old-project'), null);
  assert.equal(resolveSpaceWorkspaceId({ workspaceIds: ['new-project'], lastActiveWorkspaceId: 'old-project' }), 'new-project');
});
