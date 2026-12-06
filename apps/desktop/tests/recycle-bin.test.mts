import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  deleteLocalWorkspaceRecord,
  forgetRemovedLocalWorkspaceRecords,
  getRemovedLocalWorkspaceRecord,
  listRemovedLocalWorkspaceRecords,
  type DesktopStoreSchema,
  type StoredLocalWorkspace,
} from '../src/main/config/store.ts';
import {
  purgeRemovedLocalWorkspace,
  restoreRemovedLocalWorkspace,
} from '../src/main/workspaces/removed-workspaces.ts';
import { localizeElectronErrorMessage } from '../src/renderer/src/lib/localize-electron-error.ts';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

function project(id: string, root: string, extra: Partial<StoredLocalWorkspace> = {}): StoredLocalWorkspace {
  return {
    id,
    kind: 'local',
    label: root.split('/').at(-1)!,
    workspaceRoot: root,
    workspaceKey: `local://${root}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...extra,
  };
}

function createStore(initial: Partial<DesktopStoreSchema>) {
  const values = {
    workspaces: [],
    removedWorkspaces: [],
    chatIds: {},
    currentFolder: null,
    lastActiveWorkspaceId: null,
    ...initial,
  } as unknown as DesktopStoreSchema;
  return {
    get<K extends keyof DesktopStoreSchema>(key: K): DesktopStoreSchema[K] {
      return values[key];
    },
    set<K extends keyof DesktopStoreSchema>(key: K, value: DesktopStoreSchema[K]): void {
      values[key] = value;
    },
    values,
  };
}

test('deleting a project keeps its whole record in the recycle bin', () => {
  const cairnly = project('ws_aaaaaaaaaaaa', '/repo/cairnly', { appearance: { icon: 'rocket', color: 'teal' } as never });
  const docs = project('ws_bbbbbbbbbbbb', '/repo/docs');
  const store = createStore({ workspaces: [cairnly, docs] });

  deleteLocalWorkspaceRecord(store, docs.id);
  deleteLocalWorkspaceRecord(store, cairnly.id);

  assert.deepEqual(store.values.workspaces, []);
  const binned = listRemovedLocalWorkspaceRecords(store);
  // The most recently deleted first, each exactly as it was.
  assert.deepEqual(binned.map((entry) => entry.id), [cairnly.id, docs.id]);
  const { removedAt, ...record } = binned[0];
  assert.deepEqual(record, cairnly);
  assert.ok(!Number.isNaN(Date.parse(removedAt)));
  assert.throws(() => getRemovedLocalWorkspaceRecord(store, 'ws_cccccccccccc'), /not in the recycle bin/);
});

test('a project added back leaves the recycle bin, by id or by folder', () => {
  const cairnly = project('ws_aaaaaaaaaaaa', '/repo/cairnly');
  const docs = project('ws_bbbbbbbbbbbb', '/repo/docs');
  const store = createStore({ workspaces: [cairnly, docs] });
  deleteLocalWorkspaceRecord(store, cairnly.id);
  deleteLocalWorkspaceRecord(store, docs.id);

  forgetRemovedLocalWorkspaceRecords(store, { id: 'ws_cccccccccccc', workspaceKey: docs.workspaceKey });
  assert.deepEqual(listRemovedLocalWorkspaceRecords(store).map((entry) => entry.id), [cairnly.id]);
  forgetRemovedLocalWorkspaceRecords(store, { id: cairnly.id });
  assert.deepEqual(listRemovedLocalWorkspaceRecords(store), []);
});

test('restoring puts the record back before registering, and undoes that if registering fails', async () => {
  const cairnly = project('ws_aaaaaaaaaaaa', '/repo/cairnly', { label: 'Cairnly (renamed)' });
  const store = createStore({ workspaces: [cairnly] });
  deleteLocalWorkspaceRecord(store, cairnly.id);

  const seenAtRegister: StoredLocalWorkspace[][] = [];
  await assert.rejects(
    restoreRemovedLocalWorkspace(store, cairnly.id, {
      folderExists: () => true,
      register: async () => {
        seenAtRegister.push(store.values.workspaces as StoredLocalWorkspace[]);
        throw new Error('runtime unavailable');
      },
    }),
    /runtime unavailable/,
  );
  // Registration saw the record as it was, so it keeps its name and age...
  assert.deepEqual(seenAtRegister, [[cairnly]]);
  // ...and a failure leaves the project in the bin, not half restored.
  assert.deepEqual(store.values.workspaces, []);
  assert.equal(listRemovedLocalWorkspaceRecords(store).length, 1);

  const restored = await restoreRemovedLocalWorkspace(store, cairnly.id, {
    folderExists: () => true,
    register: async (root) => {
      // Registering is what takes it out of the bin (activateLocalWorkspace).
      forgetRemovedLocalWorkspaceRecords(store, { id: cairnly.id });
      return root;
    },
  });
  assert.equal(restored, '/repo/cairnly');
  assert.deepEqual(store.values.workspaces, [cairnly]);
  assert.deepEqual(listRemovedLocalWorkspaceRecords(store), []);
});

test('a project whose folder is gone cannot come back', async () => {
  const cairnly = project('ws_aaaaaaaaaaaa', '/repo/cairnly');
  const store = createStore({ workspaces: [cairnly] });
  deleteLocalWorkspaceRecord(store, cairnly.id);
  let registered = false;

  await assert.rejects(
    restoreRemovedLocalWorkspace(store, cairnly.id, {
      folderExists: () => false,
      register: async () => { registered = true; },
    }),
    (error: Error) => {
      const t = (key: string, options?: Record<string, unknown>) => `${key}:${String(options?.path ?? '')}`;
      assert.equal(localizeElectronErrorMessage(error.message, t), 'recycle_bin_folder_missing:/repo/cairnly');
      return true;
    },
  );
  assert.equal(registered, false);
  assert.equal(listRemovedLocalWorkspaceRecords(store).length, 1);
});

test('a stale restore does not publish its project after registration returns', async () => {
  const cairnly = project('ws_aaaaaaaaaaaa', '/repo/cairnly');
  const store = createStore({ workspaces: [cairnly] });
  deleteLocalWorkspaceRecord(store, cairnly.id);
  let current = true;

  await assert.rejects(restoreRemovedLocalWorkspace(store, cairnly.id, {
    folderExists: () => true,
    shouldPersist: () => current,
    register: async () => { current = false; return cairnly; },
  }), /stale|superseded/i);

  assert.deepEqual(store.values.workspaces, []);
  assert.equal(listRemovedLocalWorkspaceRecords(store).length, 1);
});

test('restore rollback preserves a newer project record written during registration', async () => {
  const cairnly = project('ws_aaaaaaaaaaaa', '/repo/cairnly');
  const newer = { ...cairnly, label: 'New session project', updatedAt: '2026-10-04T12:00:00Z' };
  const store = createStore({ workspaces: [cairnly] });
  deleteLocalWorkspaceRecord(store, cairnly.id);

  await assert.rejects(restoreRemovedLocalWorkspace(store, cairnly.id, {
    folderExists: () => true,
    register: async () => {
      store.values.workspaces = [newer];
      throw new Error('Registration was superseded');
    },
  }), /superseded/);

  assert.deepEqual(store.values.workspaces, [newer]);
});

test('deleting for good drops the runtime data, unless the project is live again', async () => {
  const cairnly = project('ws_aaaaaaaaaaaa', '/repo/cairnly');
  const docs = project('ws_bbbbbbbbbbbb', '/repo/docs');
  const store = createStore({ workspaces: [cairnly, docs] });
  deleteLocalWorkspaceRecord(store, cairnly.id);
  deleteLocalWorkspaceRecord(store, docs.id);
  const erased: string[] = [];

  await purgeRemovedLocalWorkspace(store, cairnly.id, async (id) => { erased.push(id); });
  // docs was added back meanwhile: its chats are in use, so only the bin entry goes.
  store.values.workspaces = [docs];
  await purgeRemovedLocalWorkspace(store, docs.id, async (id) => { erased.push(id); });

  assert.deepEqual(erased, [cairnly.id]);
  assert.deepEqual(listRemovedLocalWorkspaceRecords(store), []);
  await assert.rejects(purgeRemovedLocalWorkspace(store, cairnly.id, async () => {}), /not in the recycle bin/);
});

test('Recycle Bin settings strings have Chinese translations', () => {
  const en = JSON.parse(source('../../../packages/localization/renderer/en/settings.json'));
  const zh = JSON.parse(source('../../../packages/localization/renderer/zh-CN/settings.json'));
  for (const key of Object.keys(en).filter((name) => name.startsWith('recycle_bin'))) {
    assert.ok(zh[key], `zh-CN translates ${key}`);
  }
});
