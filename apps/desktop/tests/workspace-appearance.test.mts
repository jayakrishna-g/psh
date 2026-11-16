import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import {
  renameLocalWorkspaceRecord,
  updateLocalWorkspaceRecord,
  type DesktopStoreSchema,
  type StoredLocalWorkspace,
} from '../src/main/config/store.ts';
import { buildWorkspaceEditPatch } from '../src/renderer/src/features/workspace/lib/workspace-edit.ts';
import {
  WORKSPACE_COLOR_IDS,
  WORKSPACE_ICON_IDS,
  applyWorkspaceEditPatch,
  normalizeWorkspaceAppearance,
  parseWorkspaceEditPatch,
  workspaceEmojiGlyph,
  workspaceEmojiIcon,
} from '../src/shared/workspace-appearance.ts';

function storeWith(workspace: StoredLocalWorkspace) {
  const values = { workspaces: [workspace] } as unknown as DesktopStoreSchema;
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

const baseWorkspace: StoredLocalWorkspace = {
  id: 'ws_111111111111',
  kind: 'local',
  label: 'Alpha',
  workspaceRoot: '/repo/alpha',
  workspaceKey: 'local://alpha',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

test('appearance keeps only curated icons, colors and single emoji', () => {
  assert.deepEqual(normalizeWorkspaceAppearance({ icon: 'rocket', color: 'teal' }), {
    icon: 'rocket',
    color: 'teal',
  });
  assert.deepEqual(normalizeWorkspaceAppearance({ icon: 'emoji:🚀' }), { icon: 'emoji:🚀' });
  assert.deepEqual(normalizeWorkspaceAppearance({ icon: 'emoji:👩🏽‍💻' }), { icon: 'emoji:👩🏽‍💻' });
  assert.deepEqual(normalizeWorkspaceAppearance({ icon: 'emoji:🇨🇳' }), { icon: 'emoji:🇨🇳' });
  // Unknown ids, words, markup and multi-emoji strings are dropped, not stored.
  assert.equal(normalizeWorkspaceAppearance({ icon: 'not-an-icon', color: 'mauve' }), undefined);
  assert.equal(normalizeWorkspaceAppearance({ icon: 'emoji:hello' }), undefined);
  assert.equal(normalizeWorkspaceAppearance({ icon: 'emoji:<b>' }), undefined);
  assert.equal(normalizeWorkspaceAppearance({ icon: `emoji:${'🚀'.repeat(9)}` }), undefined);
  assert.deepEqual(normalizeWorkspaceAppearance({ icon: 'bogus', color: 'red' }), { color: 'red' });
  assert.equal(normalizeWorkspaceAppearance(null), undefined);
  assert.equal(normalizeWorkspaceAppearance(['rocket']), undefined);

  assert.equal(workspaceEmojiIcon(' 🧪 '), 'emoji:🧪');
  assert.equal(workspaceEmojiIcon('ab'), null);
  assert.equal(workspaceEmojiGlyph('emoji:🧪'), '🧪');
  assert.equal(workspaceEmojiGlyph('rocket'), null);
  assert.equal(new Set(WORKSPACE_ICON_IDS).size, WORKSPACE_ICON_IDS.length);
  assert.equal(new Set(WORKSPACE_COLOR_IDS).size, WORKSPACE_COLOR_IDS.length);
});

test('edit patches validate the name and normalize appearance at the IPC boundary', () => {
  assert.deepEqual(parseWorkspaceEditPatch({ label: '  Beta ' }), { label: 'Beta' });
  assert.deepEqual(parseWorkspaceEditPatch({ appearance: null }), { appearance: null });
  assert.deepEqual(parseWorkspaceEditPatch({ appearance: { icon: 'bogus' } }), { appearance: null });
  assert.deepEqual(parseWorkspaceEditPatch({ appearance: { icon: 'bot', color: 'sky' } }), {
    appearance: { icon: 'bot', color: 'sky' },
  });
  assert.throws(() => parseWorkspaceEditPatch({ label: '   ' }), /cannot be empty/);
  assert.throws(() => parseWorkspaceEditPatch('rename'), /must be an object/);
});

test('applying a patch sets, keeps or removes appearance without touching other fields', () => {
  const now = '2026-02-02T00:00:00.000Z';
  const themed = applyWorkspaceEditPatch(baseWorkspace, { appearance: { icon: 'rocket', color: 'violet' } }, now);
  assert.deepEqual(themed.appearance, { icon: 'rocket', color: 'violet' });
  assert.equal(themed.label, 'Alpha');
  assert.equal(themed.updatedAt, now);

  const renamed = applyWorkspaceEditPatch(themed, { label: 'Alpha 2' }, now);
  assert.deepEqual(renamed.appearance, { icon: 'rocket', color: 'violet' });

  const reset = applyWorkspaceEditPatch(renamed, { appearance: null }, now);
  assert.equal('appearance' in reset, false);
  assert.throws(() => applyWorkspaceEditPatch(baseWorkspace, { label: ' ' }, now), /cannot be empty/);
});

test('local workspace records keep their icon across renames and reset on request', () => {
  const store = storeWith(baseWorkspace);
  updateLocalWorkspaceRecord(store, baseWorkspace.id, { appearance: { icon: 'emoji:🧪', color: 'green' } }, '2026-03-01T00:00:00.000Z');
  renameLocalWorkspaceRecord(store, baseWorkspace.id, 'Lab', '2026-03-02T00:00:00.000Z');
  assert.equal(store.values.workspaces[0]?.label, 'Lab');
  assert.deepEqual(store.values.workspaces[0]?.appearance, { icon: 'emoji:🧪', color: 'green' });

  updateLocalWorkspaceRecord(store, baseWorkspace.id, { appearance: null });
  assert.equal(store.values.workspaces[0]?.appearance, undefined);
  assert.throws(() => updateLocalWorkspaceRecord(store, 'ws_999999999999', { label: 'x' }), /was not found/);
});

test('the edit dialog sends only what changed', () => {
  const original = { label: 'Alpha', appearance: { icon: 'rocket' as const } };
  assert.equal(buildWorkspaceEditPatch(original, { label: 'Alpha', appearance: { icon: 'rocket' } }), null);
  assert.deepEqual(buildWorkspaceEditPatch(original, { label: ' Beta ', appearance: { icon: 'rocket' } }), {
    label: 'Beta',
  });
  assert.deepEqual(buildWorkspaceEditPatch(original, { label: 'Alpha', appearance: {} }), { appearance: null });
  assert.deepEqual(buildWorkspaceEditPatch({ label: 'Alpha' }, { label: 'Alpha', appearance: { color: 'red' } }), {
    appearance: { color: 'red' },
  });
  // A cleared name never reaches main; the dialog disables Save instead.
  assert.equal(buildWorkspaceEditPatch(original, { label: '  ', appearance: { icon: 'rocket' } }), null);
});

test('re-registering and re-adding projects carry the stored appearance forward', async t => {
  const { managerWithRecords } = createRequire(import.meta.url)('./fixtures/workspace-manager-harness.cjs');
  const original = { ...baseWorkspace, appearance: { icon: 'emoji:🧪', color: 'teal' } };
  const { manager, values } = managerWithRecords([original]);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ workspace_id: original.id }));

  await manager.activateLocalWorkspace(original.workspaceRoot, 'http://runtime.test');
  assert.deepEqual(manager.listLocalWorkspaces()[0].appearance, original.appearance);
  manager.deleteLocalWorkspace(original.id);
  await manager.activateLocalWorkspace(original.workspaceRoot, 'http://runtime.test');
  assert.deepEqual(manager.listLocalWorkspaces()[0].appearance, original.appearance);
  assert.equal(values.workspaces[0].createdAt, original.createdAt);
  assert.equal(values.workspaces[0].label, original.label);
  assert.deepEqual(values.removedWorkspaces, []);
});

test('explicit re-add cannot overwrite a newer archived record while registration is pending', async t => {
  const { managerWithRecords } = createRequire(import.meta.url)('./fixtures/workspace-manager-harness.cjs');
  const original = { ...baseWorkspace, appearance: { icon: 'rocket', color: 'teal' } };
  const { manager, values } = managerWithRecords([original]);
  manager.deleteLocalWorkspace(original.id);
  t.mock.method(globalThis, 'fetch', async () => {
    values.removedWorkspaces[0].label = 'Newer archived identity';
    return Response.json({ workspace_id: original.id });
  });

  await assert.rejects(manager.activateLocalWorkspace(original.workspaceRoot, 'http://runtime.test'), /Archived workspace changed/i);

  assert.deepEqual(values.workspaces, []);
  assert.equal(values.removedWorkspaces[0].label, 'Newer archived identity');
});

test('explicit re-add cannot publish archived metadata after the authenticated actor changes', async t => {
  const { managerWithRecords } = createRequire(import.meta.url)('./fixtures/workspace-manager-harness.cjs');
  const original = { ...baseWorkspace, appearance: { icon: 'rocket', color: 'teal' } };
  const { manager, values } = managerWithRecords([original]);
  manager.deleteLocalWorkspace(original.id);
  t.mock.method(globalThis, 'fetch', async () => {
    manager.setAuthenticatedUserId('another-user');
    return Response.json({ workspace_id: original.id });
  });

  await assert.rejects(manager.activateLocalWorkspace(original.workspaceRoot, 'http://runtime.test'), /Archived workspace changed/i);

  assert.deepEqual(values.workspaces, []);
  assert.deepEqual(values.removedWorkspaces[0].appearance, original.appearance);
});
