import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAddRemoteWorkspaceRequest } from '../src/main/ssh/ipc-validation.ts';
import { ensureSshSpace, reconcileStoredSpaces } from '../src/main/spaces/space-store.ts';
import { DEFAULT_SPACE_THEME } from '../src/shared/space-types.ts';

const connection = { host: 'build.internal', user: 'dev', port: 22 };
const request = { ...connection, label: 'Project', remoteRoot: '/workspace/project' };

test('Space identity survives IPC validation and rejects invalid names and icons', () => {
  assert.deepEqual(parseAddRemoteWorkspaceRequest({ ...request, spacePreferences: { name: '  Research  ', icon: 'flask' } }).spacePreferences,
    { name: 'Research', icon: 'flask' });
  for (const spacePreferences of [{ name: ' ', icon: 'flask' }, { name: 'x'.repeat(65), icon: 'flask' }, { name: 'Lab', icon: 'bogus' }, null]) {
    assert.throws(() => parseAddRemoteWorkspaceRequest({ ...request, spacePreferences }));
  }
  assert.equal(parseAddRemoteWorkspaceRequest(request).spacePreferences, undefined);
});

test('new Space keeps its chosen identity, starts on the default theme, and never renames an existing connection', () => {
  const values: Record<string, any> = { workspaces: [], spaces: [], lastActiveWorkspaceId: null };
  const store = { get: (key: string) => values[key], set: (key: string, value: unknown) => { values[key] = value; } };
  reconcileStoredSpaces(store as never);
  const created = ensureSshSpace(store as never, connection, { preferences: { name: 'Research', icon: 'flask' } });
  assert.equal(created.name, 'Research');
  assert.equal(created.icon, 'flask');
  assert.equal(created.color, DEFAULT_SPACE_THEME.color);
  assert.equal(created.surface, DEFAULT_SPACE_THEME.surface);
  const reused = ensureSshSpace(store as never, connection, { preferences: { name: 'Other', icon: 'rocket' } });
  assert.equal(reused.id, created.id);
  assert.equal(reused.name, 'Research');
  assert.equal(reused.icon, 'flask');
  assert.equal(values.spaces.length, 2);
  assert.equal(values.lastActiveSpaceId, 'space_local', 'Saving metadata never activates a connection');
});
