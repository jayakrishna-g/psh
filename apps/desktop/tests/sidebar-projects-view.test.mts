import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { sortChatsForSidebar } from '../src/renderer/src/shell/sidebar-workspace-order.ts';
import { migrateSidebarUiState } from '../src/renderer/src/state/sidebar-ui-store.ts';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const chat = (title: string | null, updated: string, created: string, pinned = false) => ({
  chat: { title, updated_at: updated, created_at: created },
  pinned,
});

test('the flat list puts pinned chats first, then orders by the Projects sort', () => {
  const rows = [
    chat('Beta', '2026-09-03', '2026-08-01'),
    chat('alpha', '2026-09-01', '2026-09-05'),
    chat(null, '2026-09-04', '2026-07-01'),
    chat('Pinned old', '2026-01-01', '2026-01-01', true),
  ];
  const titles = (mode: 'recent' | 'created' | 'name') =>
    sortChatsForSidebar(rows, mode).map((row) => row.chat.title ?? 'untitled');

  assert.deepEqual(titles('recent'), ['Pinned old', 'untitled', 'Beta', 'alpha']);
  assert.deepEqual(titles('created'), ['Pinned old', 'alpha', 'Beta', 'untitled']);
  // Case-insensitive; an untitled chat sorts as its row reads, "New chat".
  assert.deepEqual(titles('name'), ['Pinned old', 'alpha', 'Beta', 'untitled']);
});

test('saved sidebar state moves to one Projects sort and to project grouping', () => {
  // v2 stored a sort per section; the Local section's carries over.
  assert.deepEqual(
    migrateSidebarUiState({ workspaceSortModes: { pinned: 'name', local: 'created' } }),
    { projectGrouping: 'project', projectSortMode: 'created', doneShelfExpanded: false },
  );
  // v1 stored one mode for everything.
  assert.equal(migrateSidebarUiState({ workspaceSortMode: 'name' }).projectSortMode, 'name');
  // Nothing saved, or something unreadable, falls back to recent activity.
  assert.equal(migrateSidebarUiState(undefined).projectSortMode, 'recent');
  assert.equal(migrateSidebarUiState({ projectSortMode: 'bogus' }).projectSortMode, 'recent');
  // A record keeps its other choices; v5 moves its list to project grouping once.
  assert.deepEqual(
    migrateSidebarUiState({ projectGrouping: 'none', projectSortMode: 'name', sidebarOpen: false }),
    { projectGrouping: 'project', projectSortMode: 'name', sidebarOpen: false, doneShelfExpanded: false },
  );
});

test('chats without a project sit under "Chats"', () => {
  const english = JSON.parse(source('../../../packages/localization/renderer/en/sidebar.json'));
  const chinese = JSON.parse(source('../../../packages/localization/renderer/zh-CN/sidebar.json'));
  assert.equal(english.projectless_chats, 'Chats');
  assert.equal(chinese.projectless_chats, '聊天');
  assert.equal('no_project' in english, false);
});
