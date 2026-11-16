import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildRemoteWorkspaceKey,
  type DesktopStoreSchema,
  type StoredRemoteWorkspace,
} from '../src/main/config/store.ts';
import {
  reconcileStoredSpaces,
  recordActiveWorkspaceSpace,
} from '../src/main/spaces/space-store.ts';
import { DEFAULT_SPACE_THEME, LOCAL_SPACE_ID, SPACE_THEME_DEFAULT_VERSION, parseSpacePreferences } from '../src/shared/space-types.ts';

function remoteWorkspace(
  id: string,
  remoteRoot: string,
  overrides: Partial<StoredRemoteWorkspace> = {},
): StoredRemoteWorkspace {
  const connection = {
    host: 'build.internal',
    user: 'developer',
    port: 22,
    identityFile: '/tmp/test-key',
    configAlias: 'build-box',
    ...overrides,
  };
  return {
    id,
    kind: 'ssh',
    label: remoteRoot.split('/').at(-1) ?? remoteRoot,
    remoteRoot,
    workspaceRoot: remoteRoot,
    workspaceKey: buildRemoteWorkspaceKey({ ...connection, remoteRoot }),
    createdAt: '2026-08-31T00:00:00.000Z',
    updatedAt: '2026-08-31T00:00:00.000Z',
    ...connection,
    ...overrides,
  };
}

function fakeStore(workspaces: StoredRemoteWorkspace[]) {
  const values = {
    workspaces,
    spaces: [],
    lastActiveWorkspaceId: workspaces[0]?.id ?? null,
    lastActiveSpaceId: LOCAL_SPACE_ID,
    // Already on the current default theme: these tests cover what follows it.
    spaceThemeDefaultVersion: SPACE_THEME_DEFAULT_VERSION,
  } as unknown as DesktopStoreSchema;
  return {
    values,
    get<K extends keyof DesktopStoreSchema>(key: K): DesktopStoreSchema[K] {
      return values[key];
    },
    set<K extends keyof DesktopStoreSchema>(key: K, value: DesktopStoreSchema[K]): void {
      values[key] = value;
    },
  };
}

test('Space migration groups projects by SSH connection rather than path', () => {
  const store = fakeStore([
    remoteWorkspace('ws_111111111111', '/workspace/one'),
    remoteWorkspace('ws_222222222222', '/workspace/two'),
  ]);
  let ids = 0;
  const spaces = reconcileStoredSpaces(store as never, {
    now: '2026-08-31T01:00:00.000Z',
    createId: () => `${++ids}`.padStart(12, '0'),
  });

  assert.equal(spaces.length, 2);
  const sshSpace = spaces.find((space) => space.kind === 'ssh');
  assert.ok(sshSpace);
  assert.equal(sshSpace.name, 'build-box');
  assert.equal(sshSpace.lastActiveWorkspaceId, 'ws_111111111111');
  assert.deepEqual(
    new Set(store.values.workspaces.map((workspace) => workspace.spaceId)),
    new Set([sshSpace.id]),
  );
  assert.equal(store.values.lastActiveSpaceId, sshSpace.id);

  // After migration, Space selection is independent from the legacy global
  // last-workspace pointer. Selecting This Mac must not bounce back to SSH.
  store.values.lastActiveSpaceId = LOCAL_SPACE_ID;
  const rerun = reconcileStoredSpaces(store as never, {
    now: '2026-09-01T00:00:00.000Z',
    createId: () => 'must-not-be-used',
  });
  assert.equal(rerun.find((space) => space.kind === 'ssh')?.id, sshSpace.id);
  assert.equal(store.values.lastActiveSpaceId, LOCAL_SPACE_ID);
});

test('different SSH identities become different Spaces', () => {
  const store = fakeStore([
    remoteWorkspace('ws_111111111111', '/workspace/one'),
    remoteWorkspace('ws_222222222222', '/workspace/two', {
      identityFile: '/tmp/other-key',
    }),
  ]);
  let ids = 0;
  const spaces = reconcileStoredSpaces(store as never, {
    createId: () => `${++ids}`.padStart(12, '0'),
  });
  assert.equal(spaces.filter((space) => space.kind === 'ssh').length, 2);
});

test('reconciliation separates alias logins without losing the original customized Space or projects', () => {
  const store = fakeStore([
    remoteWorkspace('ws_111111111111', '/srv/repo', { user: 'Alice' }),
    remoteWorkspace('ws_222222222222', '/srv/repo', { user: 'alice' }),
    remoteWorkspace('ws_333333333333', '/srv/repo', { user: 'bob' }),
  ]);
  store.values.spaces = [{
    id: 'space_existing', kind: 'ssh', name: 'My build machine', icon: 'flask', color: '#123abc', surface: '#445566',
    host: 'build.internal', user: 'Alice', port: 22, configAlias: 'build-box', identityFile: '/tmp/test-key',
    lastActiveWorkspaceId: 'ws_111111111111', createdAt: '2026-08-31T00:00:00.000Z', updatedAt: '2026-08-31T00:00:00.000Z',
  }];
  store.values.lastActiveSpaceId = 'space_existing';
  let ids = 0;
  const spaces = reconcileStoredSpaces(store as never, { createId: () => `${++ids}`.padStart(12, '0') });
  const machines = spaces.filter(space => space.kind === 'ssh');
  assert.equal(machines.length, 3);
  assert.equal(new Set(store.values.workspaces.map(workspace => workspace.spaceId)).size, 3);
  assert.equal(store.values.workspaces[0].spaceId, 'space_existing');
  assert.equal(machines.find(space => space.id === 'space_existing')?.name, 'My build machine');
  assert.equal(machines.find(space => space.id === 'space_existing')?.surface, '#445566');
  assert.equal(store.values.lastActiveSpaceId, 'space_existing');
  const rerun = reconcileStoredSpaces(store as never, { createId: () => assert.fail('a second migration must not create Spaces') });
  assert.deepEqual(rerun, spaces);
});

test('legacy local accent can be handed off after boot migration, exactly once', () => {
  const store = fakeStore([]);
  reconcileStoredSpaces(store as never);
  // Main can boot (and even restart) before renderer preferences arrive.
  reconcileStoredSpaces(store as never);
  const migrated = reconcileStoredSpaces(store as never, { localAccent: '#e879f9' });
  assert.equal(migrated[0].color, '#e879f9');
  assert.equal(reconcileStoredSpaces(store as never, { localAccent: '#123456' })[0].color, '#e879f9');
});

test('an existing Space customization is never replaced by legacy appearance preferences', () => {
  const store = fakeStore([]);
  reconcileStoredSpaces(store as never);
  store.values.spaces[0] = { ...store.values.spaces[0], color: '#123abc', accentMigrationPending: false };
  assert.equal(reconcileStoredSpaces(store as never, { localAccent: '#e879f9' })[0].color, '#123abc');
});

test('legacy local main-area color migrates once without leaking into SSH Spaces', () => {
  const store = fakeStore([remoteWorkspace('ws_111111111111', '/workspace/one')]);
  reconcileStoredSpaces(store as never, { createId: () => '123456789abc' });
  const migrated = reconcileStoredSpaces(store as never, { localAccent: '#E879F9', localSurface: '#F2EAD9' });
  assert.equal(migrated.find(space => space.kind === 'local')?.surface, '#f2ead9');
  assert.equal(migrated.find(space => space.kind === 'ssh')?.surface, null);
  assert.equal(reconcileStoredSpaces(store as never, { localSurface: '#ccd0da' })[0].surface, '#f2ead9', 'Later renderer defaults cannot overwrite the migrated pairing');
});

test('an explicit Auto main-area color is a saved choice, not another migration', () => {
  const store = fakeStore([]);
  reconcileStoredSpaces(store as never, { localSurface: null });
  assert.equal(store.values.spaces[0].surface, null);
  assert.equal(reconcileStoredSpaces(store as never, { localSurface: '#ccd0da' })[0].surface, null);
});

test('Space preferences carry per-mode main-area colors: a color, Auto, or nothing', () => {
  const base = { name: 'This computer', icon: 'monitor', color: '#4B5058' };
  assert.deepEqual(
    parseSpacePreferences({ ...base, darkSurface: '#0A0A0A' }),
    { name: 'This computer', icon: 'monitor', color: '#4b5058', darkSurface: '#0a0a0a' },
  );
  assert.equal('darkSurface' in parseSpacePreferences(base), false, 'An unset dark color stays unset');
  assert.throws(() => parseSpacePreferences({ ...base, darkSurface: 'black' }), /dark main-area color/);
  // The sidebar has one color in both modes; a retired dark sidebar color is ignored.
  assert.equal('darkShell' in parseSpacePreferences({ ...base, darkShell: '#101418' }), false);
  assert.equal(parseSpacePreferences({ ...base, lightSurface: '#F2EAD9' }).lightSurface, '#f2ead9');
  assert.throws(() => parseSpacePreferences({ ...base, lightSurface: 'cream' }), /light main-area color/);
});

test('per-mode colors survive reconciliation, Auto included; invalid and retired ones are dropped', () => {
  const store = fakeStore([remoteWorkspace('ws_111111111111', '/workspace/one')]);
  reconcileStoredSpaces(store as never, { createId: () => '123456789abc', localSurface: '#eceef1' });
  // Saving appends them, as the preferences merge does.
  store.values.spaces = store.values.spaces.map((space) => (space.kind === 'local'
    ? { ...space, darkShell: '#101418', darkSurface: '#0A0A0A', lightSurface: '#F2EAD9' }
    : { ...space, lightSurface: 'not-a-color', darkSurface: '#101418' }));
  const reconciled = reconcileStoredSpaces(store as never);
  const local = reconciled.find((space) => space.kind === 'local')!;
  const ssh = reconciled.find((space) => space.kind === 'ssh')!;
  assert.equal('darkShell' in local, false, 'The retired dark sidebar color is dropped');
  assert.equal(local.darkSurface, '#0a0a0a');
  assert.equal(local.lightSurface, '#f2ead9');
  assert.equal('lightSurface' in ssh, false, 'An invalid stored color is dropped');
  assert.equal(ssh.darkSurface, '#101418');

  // Once clean, a pass leaves the stored Spaces untouched.
  let writes = 0;
  const set = store.set.bind(store);
  store.set = (key, value) => {
    if (key === 'spaces') writes += 1;
    set(key, value);
  };
  reconcileStoredSpaces(store as never);
  assert.equal(writes, 0);
});

test('workspace activation records the owning Space and its restore target', () => {
  const workspace = remoteWorkspace('ws_111111111111', '/workspace/one');
  const store = fakeStore([workspace]);
  reconcileStoredSpaces(store as never, { createId: () => '123456789abc' });
  store.values.lastActiveSpaceId = LOCAL_SPACE_ID;

  const spaceId = recordActiveWorkspaceSpace(store as never, workspace.id);
  assert.notEqual(spaceId, LOCAL_SPACE_ID);
  assert.equal(store.values.lastActiveSpaceId, spaceId);
  assert.equal(
    store.values.spaces.find((space) => space.id === spaceId)?.lastActiveWorkspaceId,
    workspace.id,
  );
});

test('Spaces start on the default theme, keep a color their user picks, and keep customized icons', () => {
  const store = fakeStore([
    remoteWorkspace('ws_111111111111', '/workspace/one'),
    remoteWorkspace('ws_222222222222', '/workspace/two', { host: 'other.internal', configAlias: 'other-box' }),
  ]);
  let ids = 0;
  const spaces = reconcileStoredSpaces(store as never, { createId: () => `${++ids}`.padStart(12, '0') });
  assert.deepEqual(spaces.map((space) => space.color), Array(3).fill(DEFAULT_SPACE_THEME.color));
  assert.equal(spaces[0].icon, 'monitor');
  assert.equal(spaces[1].icon, 'server');
  for (const space of spaces) assert.match(space.color!, /^#[0-9a-f]{6}$/i);
  store.values.spaces[1] = { ...spaces[1], name: 'Build lab', icon: 'flask', color: '#123abc' };
  const rerun = reconcileStoredSpaces(store as never);
  assert.deepEqual(rerun.map((space) => space.color), [spaces[0].color, '#123abc', spaces[2].color]);
  assert.equal(rerun[1].icon, 'flask');
  assert.equal(rerun[1].name, 'Build lab');
});

test('a machine not yet on the default theme puts every Space on it once, then keeps what users pick', () => {
  const store = fakeStore([remoteWorkspace('ws_111111111111', '/workspace/one')]);
  delete (store.values as Partial<DesktopStoreSchema>).spaceThemeDefaultVersion;
  store.values.spaces = [
    { id: LOCAL_SPACE_ID, kind: 'local', name: 'This computer', icon: 'monitor', color: '#4b5058', surface: '#eceef1',
      darkSurface: '#111111', lightSurface: '#fafafa', lastActiveWorkspaceId: null, createdAt: '', updatedAt: '' },
  ] as never;
  const switched = reconcileStoredSpaces(store as never, { createId: () => '123456789abc' });
  for (const space of switched) {
    assert.equal(space.color, DEFAULT_SPACE_THEME.color, `${space.id} wears the default shell`);
    assert.equal(space.surface, DEFAULT_SPACE_THEME.surface, `${space.id} wears the default main area`);
    assert.equal('darkSurface' in space || 'lightSurface' in space, false, 'per-mode colors are cleared so the pairing is exact');
  }
  assert.equal(store.values.spaceThemeDefaultVersion, SPACE_THEME_DEFAULT_VERSION);
  // A theme picked afterwards survives every later start.
  store.values.spaces = store.values.spaces.map((space) => ({ ...space, color: '#123abc', surface: '#eeeeee' }));
  const kept = reconcileStoredSpaces(store as never);
  assert.deepEqual(kept.map((space) => [space.color, space.surface]), kept.map(() => ['#123abc', '#eeeeee']));
});

test('the local Space takes a neutral name unless the user renamed it', () => {
  for (const [stored, expected] of [
    [undefined, 'This computer'],
    ['This Mac', 'This computer'],
    ['  ', 'This computer'],
    ['Studio desk', 'Studio desk'],
  ] as const) {
    const store = fakeStore([]);
    if (stored !== undefined) {
      store.values.spaces = [{
        id: LOCAL_SPACE_ID, kind: 'local', name: stored, lastActiveWorkspaceId: null,
        createdAt: '2026-08-31T00:00:00.000Z', updatedAt: '2026-08-31T00:00:00.000Z',
      }] as DesktopStoreSchema['spaces'];
    }
    const local = reconcileStoredSpaces(store).find((space) => space.kind === 'local');
    assert.equal(local?.name, expected, JSON.stringify(stored));
    assert.equal(store.values.spaces.find((space) => space.kind === 'local')?.name, expected);
  }
});
