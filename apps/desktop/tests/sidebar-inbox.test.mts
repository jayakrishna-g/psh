import assert from 'node:assert/strict';
import test from 'node:test';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});

const { groupIntoShelves, inboxShelfFor, isChatDone, INBOX_SHELF_ORDER } = await import(
  '../src/renderer/src/shell/sidebar-chat-state.ts'
);
const { isPrimaryModifierKey, jumpHintLabel, jumpIndexFor } = await import(
  '../src/renderer/src/shell/sidebar-jump-keys.ts'
);
const { DEFAULT_SIDEBAR_PROJECT_GROUPING, migrateSidebarUiState } = await import(
  '../src/renderer/src/state/sidebar-ui-store.ts'
);

test('a chat is done while nothing has happened in it since it was marked', () => {
  const doneAt = '2026-10-18T10:00:05.000000+00:00';
  assert.equal(isChatDone({ extra: { done_at: doneAt }, updated_at: '2026-10-18T10:00:00+00:00' }), true);
  assert.equal(isChatDone({ extra: { done_at: doneAt }, updated_at: doneAt }), true);
  // A turn or a rename after it brings the chat back.
  assert.equal(isChatDone({ extra: { done_at: doneAt }, updated_at: '2026-10-18T10:02:00+00:00' }), false);
  assert.equal(isChatDone({ extra: { done_at: null }, updated_at: '2026-10-18T10:00:00+00:00' }), false);
  assert.equal(isChatDone({ extra: {}, updated_at: null }), false);
  assert.equal(isChatDone({ extra: { done_at: 'not a date' } }), false);
});

test('attention outranks Done, and Done outranks a pin', () => {
  const none = { needsYou: false, working: false, pinned: false, done: false };
  assert.equal(inboxShelfFor(none), 'recent');
  assert.equal(inboxShelfFor({ ...none, pinned: true }), 'pinned');
  assert.equal(inboxShelfFor({ ...none, pinned: true, done: true }), 'done');
  assert.equal(inboxShelfFor({ ...none, done: true, working: true }), 'working');
  assert.equal(inboxShelfFor({ ...none, done: true, working: true, needsYou: true }), 'needs-you');
});

test('shelves come in inbox order, keep the list order, and drop when empty', () => {
  const rows = [
    { id: 'a', shelf: 'recent' },
    { id: 'b', shelf: 'done' },
    { id: 'c', shelf: 'needs-you' },
    { id: 'd', shelf: 'recent' },
  ] as const;
  const shelves = groupIntoShelves(rows, (row) => row.shelf);
  assert.deepEqual(shelves.map(({ shelf, rows: r }) => [shelf, r.map((row) => row.id)]), [
    ['needs-you', ['c']],
    ['recent', ['a', 'd']],
    ['done', ['b']],
  ]);
  assert.deepEqual(INBOX_SHELF_ORDER, ['needs-you', 'working', 'pinned', 'recent', 'snoozed', 'done']);
});

test('⌘1–9 (Ctrl elsewhere) picks a row; other chords do not', () => {
  const mac = { meta: true };
  const other = { ctrl: true };
  const press = (code: string, mods: Partial<Record<'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey', boolean>>) => ({
    key: code.replace('Digit', ''), code, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods,
  });
  assert.equal(jumpIndexFor(press('Digit1', { metaKey: true }), mac), 0);
  assert.equal(jumpIndexFor(press('Digit9', { metaKey: true }), mac), 8);
  assert.equal(jumpIndexFor(press('Digit3', { ctrlKey: true }), other), 2);
  assert.equal(jumpIndexFor(press('Digit3', { ctrlKey: true }), mac), null);
  assert.equal(jumpIndexFor(press('Digit3', { metaKey: true, shiftKey: true }), mac), null);
  assert.equal(jumpIndexFor(press('Digit0', { metaKey: true }), mac), null);
  assert.equal(jumpIndexFor(press('KeyK', { metaKey: true }), mac), null);
  assert.equal(isPrimaryModifierKey('Meta', mac), true);
  assert.equal(isPrimaryModifierKey('Control', other), true);
  assert.equal(isPrimaryModifierKey('Control', mac), false);
  assert.equal(jumpHintLabel(0, mac), '⌘1');
  assert.equal(jumpHintLabel(4, other), 'Ctrl+5');
});

test('project grouping is the default list, and every saved list moves to it once', () => {
  assert.equal(DEFAULT_SIDEBAR_PROJECT_GROUPING, 'project');
  const migrated = migrateSidebarUiState({ projectGrouping: 'none', projectSortMode: 'name' });
  assert.equal(migrated.projectGrouping, 'project');
  assert.equal(migrated.projectSortMode, 'name');
  assert.equal(migrated.doneShelfExpanded, false);
  assert.equal(migrateSidebarUiState({ doneShelfExpanded: true }).doneShelfExpanded, true);
});
