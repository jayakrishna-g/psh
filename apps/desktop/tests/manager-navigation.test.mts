import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileManagerNavigation } from '../src/main/workspaces/manager-navigation.ts';
import {
  deleteLocalWorkspaceRecord, forgetRemovedLocalWorkspaceRecords, listRemovedLocalWorkspaceRecords,
  type DesktopStoreSchema, type StoredLocalWorkspace,
} from '../src/main/config/store.ts';
import { restoreRemovedLocalWorkspace } from '../src/main/workspaces/removed-workspaces.ts';
import * as workspaceRecords from '../src/main/config/store.ts';

test('manager workspace changes attach without switching focus and preserve newer user names', async () => {
  const records = new Map<string, { id: string; label: string; updated_at: string }>();
  const actions: string[] = [];
  const ports = {
    list: () => [...records.values()],
    removed: () => [],
    restore: async () => { throw new Error('There is no archived project'); },
    archiveUnlisted: async () => { throw new Error('Every archived project is already listed'); },
    attach: async (id: string, root: string, name: string) => {
      actions.push(`attach:${id}:${root}`);
      records.set(id, { id, label: name, updated_at: '2026-10-04T12:00:01Z' });
    },
    rename: async (id: string, name: string) => {
      actions.push(`rename:${id}`);
      records.set(id, { id, label: name, updated_at: '2026-10-04T12:01:01Z' });
    },
    forget: async (id: string) => { actions.push(`forget:${id}`); records.delete(id); },
  };
  const create = { id: 'ws-1', workspace_root: '/project', name: 'Project', deleted: false, updated_at: '2026-10-04T12:00:00Z' };
  await reconcileManagerNavigation([create], ports);
  await reconcileManagerNavigation([create], ports);
  assert.deepEqual(actions, ['attach:ws-1:/project']);
  await reconcileManagerNavigation([{ ...create, name: 'Renamed', updated_at: '2026-10-04T12:01:00Z' }], ports);
  assert.equal(records.get('ws-1')?.label, 'Renamed');
  records.set('ws-1', { id: 'ws-1', label: 'User name', updated_at: '2026-10-04T12:02:00Z' });
  await reconcileManagerNavigation([{ ...create, name: 'Old name', updated_at: '2026-10-04T12:01:00Z' }], ports);
  assert.equal(records.get('ws-1')?.label, 'User name');
  await reconcileManagerNavigation([{ ...create, deleted: true, updated_at: '2026-10-04T12:03:00Z' }], ports);
  assert.equal(records.size, 0);
  assert.deepEqual(actions, ['attach:ws-1:/project', 'rename:ws-1', 'forget:ws-1']);
});

function workspaceStore() {
  const record: StoredLocalWorkspace = {
    id: 'ws_aaaaaaaaaaaa', kind: 'local', label: 'My topic',
    workspaceRoot: '/managed/topic', workspaceKey: 'local:///managed/topic',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-10-04T12:00:00Z',
    appearance: { icon: 'rocket', color: 'teal' } as never,
    isProjectless: true,
    worktree: { sourceWorkspaceId: 'ws_bbbbbbbbbbbb', sourceWorkspaceRoot: '/repo',
      gitCommonDir: '/repo/.git', branch: 'feat/topic', baseRef: 'abc', path: '/managed/topic' },
  };
  const values = { workspaces: [record], removedWorkspaces: [], chatIds: {},
    lastActiveWorkspaceId: 'ws_bbbbbbbbbbbb', currentFolder: '/repo' } as unknown as DesktopStoreSchema;
  const store = {
    get<K extends keyof DesktopStoreSchema>(key: K): DesktopStoreSchema[K] { return values[key]; },
    set<K extends keyof DesktopStoreSchema>(key: K, value: DesktopStoreSchema[K]) { values[key] = value; },
  };
  const ports = {
    list: () => values.workspaces.map(row => ({ id: row.id, label: row.label, updated_at: row.updatedAt })),
    removed: () => listRemovedLocalWorkspaceRecords(store).map(row => ({ id: row.id, removed_at: row.removedAt })),
    attach: async (id: string, root: string, name: string) => {
      values.workspaces.push({ ...record, id, workspaceRoot: root, label: name, appearance: undefined,
        isProjectless: undefined, worktree: undefined, createdAt: '2026-10-04T12:03:00Z' });
      forgetRemovedLocalWorkspaceRecords(store, { id });
    },
    rename: async (id: string, name: string) => {
      values.workspaces = values.workspaces.map(row => row.id === id ? { ...row, label: name } : row);
    },
    forget: async (id: string, archivedAt: string) => { deleteLocalWorkspaceRecord(store, id, archivedAt); },
    archiveUnlisted: async (change: { id: string; workspace_root: string; name: string; updated_at: string }) => {
      workspaceRecords.archiveUnlistedLocalWorkspaceRecord(store, {
        id: change.id, workspaceRoot: change.workspace_root, label: change.name, archivedAt: change.updated_at,
      });
    },
    restore: async (id: string) => {
      await restoreRemovedLocalWorkspace(store, id, {
        folderExists: () => true,
        register: async () => {
          forgetRemovedLocalWorkspaceRecords(store, { id });
          return undefined;
        },
      });
    },
  };
  const change = { id: record.id, workspace_root: record.workspaceRoot, name: record.label,
    deleted: true, updated_at: '2026-10-04T12:01:00Z' };
  return { store, values, record, ports, change };
}

test('restoring Coordinator archival reuses the full recycle-bin record', async () => {
  const { values, record, ports, change } = workspaceStore();
  assert.equal(await reconcileManagerNavigation([change], ports), true);
  assert.equal(values.workspaces.length, 0);
  assert.deepEqual(values.removedWorkspaces[0].appearance, { icon: 'rocket', color: 'teal' });
  assert.equal(values.removedWorkspaces[0].removedAt, change.updated_at);

  assert.equal(await reconcileManagerNavigation([{ ...change, deleted: false, updated_at: '2026-10-04T12:02:00Z' }], ports), true);

  assert.deepEqual(values.workspaces, [record]);
  assert.deepEqual(values.removedWorkspaces, []);
  assert.equal(values.lastActiveWorkspaceId, 'ws_bbbbbbbbbbbb');
  assert.equal(values.currentFolder, '/repo');
});

test('old Coordinator creation cannot resurrect a project archived later by the user', async () => {
  const { store, values, ports, change } = workspaceStore();
  deleteLocalWorkspaceRecord(store, change.id);
  values.removedWorkspaces[0].removedAt = '2026-10-04T12:02:00Z';

  assert.equal(await reconcileManagerNavigation([{ ...change, deleted: false }], ports), false);

  assert.deepEqual(values.workspaces, []);
  assert.equal(values.removedWorkspaces.length, 1);
});

test('navigation stops applying projects when its authenticated runtime scope changes', async () => {
  let current = true;
  const records: Array<{ id: string; label: string; updated_at: string }> = [];
  const change = { id: 'ws-1', workspace_root: '/one', name: 'One', deleted: false, updated_at: '2026-10-04T12:00:00Z' };
  await reconcileManagerNavigation([change, { ...change, id: 'ws-2', workspace_root: '/two' }], {
    list: () => records, removed: () => [], isCurrent: () => current,
    attach: async (id, _root, name) => { records.push({ id, label: name, updated_at: change.updated_at }); current = false; },
    rename: async () => { throw new Error('No existing projects'); },
    forget: async () => { throw new Error('No archival'); },
    restore: async () => { throw new Error('No archived projects'); },
    archiveUnlisted: async () => { throw new Error('No archival'); },
  });
  assert.deepEqual(records.map(row => row.id), ['ws-1']);
});

test('a failed earlier restore does not starve unrelated renames and archives', async () => {
  const records = new Map([
    ['rename', { id: 'rename', label: 'Before', updated_at: '2026-01-01T00:00:00Z' }],
    ['archive', { id: 'archive', label: 'Archive me', updated_at: '2026-01-01T00:00:00Z' }],
  ]);
  const failures: string[] = [];
  const changes = [
    { id: 'missing', workspace_root: '/missing', name: 'Missing', deleted: false, updated_at: '2026-02-01T00:00:00Z' },
    { id: 'rename', workspace_root: '/rename', name: 'After', deleted: false, updated_at: '2026-03-01T00:00:00Z' },
    { id: 'archive', workspace_root: '/archive', name: 'Archive me', deleted: true, updated_at: '2026-04-01T00:00:00Z' },
  ];
  const ports = {
    list: () => [...records.values()], removed: () => [{ id: 'missing', removed_at: '2026-01-01T00:00:00Z' }],
    restore: async () => { throw new Error('Folder missing'); },
    rename: async (id: string, label: string) => { records.set(id, { id, label, updated_at: '2026-05-01T00:00:00Z' }); },
    forget: async (id: string) => { records.delete(id); },
    attach: async () => {}, archiveUnlisted: async () => {},
    onError: (change: { id: string }) => { failures.push(change.id); },
  };
  assert.equal(await reconcileManagerNavigation(changes, ports), true);
  assert.equal(records.get('rename')?.label, 'After');
  assert.equal(records.has('archive'), false);
  assert.deepEqual(failures, ['missing']);
});

test('a project created and archived before its first Desktop reconciliation stays restorable after restart', async () => {
  const { values, ports, change } = workspaceStore();
  values.workspaces = [];
  assert.equal(await reconcileManagerNavigation([change], ports), true);
  const expected = {
    id: 'ws_aaaaaaaaaaaa', kind: 'local', label: 'My topic', workspaceRoot: '/managed/topic',
    workspaceKey: 'local://%2Fmanaged%2Ftopic', createdAt: '2026-10-04T12:01:00Z',
    updatedAt: '2026-10-04T12:01:00Z', removedAt: '2026-10-04T12:01:00Z',
  };
  assert.deepEqual(values.workspaces, []);
  assert.deepEqual(values.removedWorkspaces, [expected]);

  const restarted = workspaceStore();
  restarted.values.workspaces = [];
  restarted.values.removedWorkspaces = JSON.parse(JSON.stringify(values.removedWorkspaces));
  assert.equal(await reconcileManagerNavigation([change], restarted.ports), false);
  assert.deepEqual(restarted.values.removedWorkspaces, [expected]);
  assert.equal(await reconcileManagerNavigation([{ ...change, deleted: false, updated_at: '2026-10-04T12:02:00Z' }], restarted.ports), true);
  assert.deepEqual(restarted.values.removedWorkspaces, []);
  const restored: Partial<typeof expected> = { ...expected };
  delete restored.removedAt;
  assert.deepEqual(restarted.values.workspaces, [restored]);
});
