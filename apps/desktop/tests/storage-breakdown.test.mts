import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ChatFolderUsage, StorageUsageReport } from 'cairnly-runtime-bindings/storage';
import {
  chatCleanupRows,
  chatKey,
  chatPlace,
  chatStorage,
  deviceBreakdown,
  inactiveFor,
  type ChatFacts,
} from '../src/renderer/src/features/settings/lib/storage-breakdown.ts';

const DAY = 24 * 60 * 60 * 1000;

function chat(workspaceId: string, chatId: string, bytes: number): ChatFolderUsage {
  return { workspaceId, chatId, path: `/z/workspaces/${workspaceId}/chats/${chatId}`, bytes, modifiedAt: 0 };
}

const facts: ChatFacts = {
  archived: new Set([chatKey('ws_listed', 'chat_old')]),
  listedWorkspaceIds: new Set(['ws_listed']),
  removedWorkspaceIds: new Set(['ws_binned']),
  knownWorkspaceIds: new Set(['ws_listed', 'ws_forgotten']),
};

test('a chat belongs to a listed project, the Recycle bin, or a project the app no longer shows', () => {
  assert.equal(chatPlace(chat('ws_listed', 'chat_now', 1), facts), 'active');
  assert.equal(chatPlace(chat('ws_listed', 'chat_old', 1), facts), 'archived');
  assert.equal(chatPlace(chat('ws_binned', 'chat_a', 1), facts), 'removed-project');
  assert.equal(chatPlace(chat('ws_forgotten', 'chat_b', 1), facts), 'removed-project');
  // Cairnly's own workspaces are never listed or known: their chats are Cairnly's.
  assert.equal(chatPlace(chat('ws_internal', 'chat_c', 1), facts), 'active');
});

test('the device breakdown adds up to the data folder and its worktrees', () => {
  const report = {
    totalBytes: 1_000,
    categories: [
      { id: 'runtime', bytes: 300, paths: [] },
      { id: 'toolchain', bytes: 100, paths: [] },
      { id: 'logs', bytes: 50, paths: [] },
      { id: 'projects', bytes: 400, paths: [] },
      { id: 'databases', bytes: 150, paths: [] },
    ],
    chats: [chat('ws_listed', 'chat_now', 200), chat('ws_listed', 'chat_old', 60), chat('ws_binned', 'chat_a', 40)],
  } as unknown as StorageUsageReport;
  const worktrees = [{ path: '/w/a', name: 'a', repositoryRoot: null, branch: null, bytes: 500, fileCount: 1, modifiedAt: null }];

  const breakdown = deviceBreakdown(report, worktrees, facts);
  const bytes = Object.fromEntries(breakdown.segments.map((segment) => [segment.id, segment.bytes]));
  assert.deepEqual(bytes, {
    chats: 200,
    'archived-chats': 60,
    'removed-chats': 40,
    worktrees: 500,
    runtime: 400,
    logs: 50,
    other: 250,
  });
  assert.equal(breakdown.totalBytes, 1_500);
  assert.equal(breakdown.segments.reduce((total, segment) => total + segment.bytes, 0), breakdown.totalBytes);
  // Before the facts arrive every chat counts as a chat; before worktrees are measured, none.
  const early = Object.fromEntries(deviceBreakdown(report, null, null).segments.map((segment) => [segment.id, segment.bytes]));
  assert.equal(early.chats, 300);
  assert.equal(early.worktrees, 0);
});

test('chats to clean up are those the runtime knows, largest first, by how long they sat idle', () => {
  const now = Date.parse('2026-10-15T12:00:00Z');
  const records = new Map([
    [chatKey('ws_listed', 'chat_now'), { workspaceId: 'ws_listed', chatId: 'chat_now', title: 'Today', updatedAt: new Date(now - DAY).toISOString() }],
    [chatKey('ws_listed', 'chat_old'), { workspaceId: 'ws_listed', chatId: 'chat_old', title: 'Old', updatedAt: new Date(now - 120 * DAY).toISOString() }],
    [chatKey('ws_binned', 'chat_a'), { workspaceId: 'ws_binned', chatId: 'chat_a', title: null, updatedAt: new Date(now - 45 * DAY).toISOString() }],
  ]);
  const rows = chatCleanupRows(
    [chat('ws_listed', 'chat_now', 200), chat('ws_listed', 'chat_old', 60), chat('ws_binned', 'chat_a', 40), chat('ws_listed', 'no_record', 999)],
    records,
    facts,
    new Map([['ws_listed', 'cairnly']]),
  );
  assert.deepEqual(rows.map((row) => [row.chatId, row.place, row.projectLabel]), [
    ['chat_now', 'active', 'cairnly'],
    ['chat_old', 'archived', 'cairnly'],
    ['chat_a', 'removed-project', null],
  ]);
  assert.deepEqual(inactiveFor(rows, 30, now).map((row) => row.chatId), ['chat_old', 'chat_a']);
  assert.deepEqual(inactiveFor(rows, 90, now).map((row) => row.chatId), ['chat_old']);
  assert.equal(inactiveFor(rows, null, now).length, 3);
});

test('Cairnly\'s own chats are never archived or offered for cleanup, whatever their status', () => {
  const report = {
    chats: [
      { ...chat('ws_listed', 'chat_now', 10), title: 'Now', status: 'active', updatedAt: null },
      { ...chat('ws_listed', 'chat_old', 10), title: 'Old', status: 'archived', updatedAt: null },
      { ...chat('ws_internal', 'internal_1', 10), title: 'Internal', status: 'archived', updatedAt: null },
      { ...chat('ws_listed', 'no_record', 10), title: null, status: null, updatedAt: null },
    ],
    workspaces: [
      { id: 'ws_listed', root: '/p/cairnly', internal: false },
      { id: 'ws_internal', root: '/z/virtual-workspaces/internal', internal: true },
    ],
  } as unknown as StorageUsageReport;
  const projects = { listed: [{ id: 'ws_listed', label: 'cairnly', root: '/p/cairnly' }], removed: [] };

  const storage = chatStorage(report, projects);
  assert.deepEqual([...storage.facts!.archived], [chatKey('ws_listed', 'chat_old')]);
  assert.deepEqual([...storage.records.keys()], [chatKey('ws_listed', 'chat_now'), chatKey('ws_listed', 'chat_old')]);
  assert.deepEqual([...storage.facts!.knownWorkspaceIds], ['ws_listed']);
  assert.equal(chatPlace(report.chats[2], storage.facts!), 'active');
  // Until the app's projects are known nothing is classified.
  assert.equal(chatStorage(report, { listed: null, removed: [] }).facts, null);
});
