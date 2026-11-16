import assert from 'node:assert/strict';
import test from 'node:test';

import { TrayActivityState, type TrayUnreadStore } from '../src/main/app/tray-activity.ts';
import type { TrayActivitySummary } from '../src/shared/runtime-host-types.ts';

function fixture() {
  const values = new Map<string, unknown>();
  const store: TrayUnreadStore = {
    get: (key) => values.get(key),
    set: (next) => { for (const [key, value] of Object.entries(next)) values.set(key, value); },
  };
  const published: TrayActivitySummary[] = [];
  const open = (userId: string | null) => new TrayActivityState(store, userId, (activity) => published.push(activity));
  return { values, open, published };
}

const done = { chatId: 'chat-1', workspaceId: 'w', title: 'Compile the app' };
const running = { chatId: 'chat-2', workspaceId: 'w', title: 'Run the tests' };

test('an account keeps its tray unread rows across restarts, and no other account sees them', () => {
  const f = fixture();
  f.open('alice').setUnread('alice', [done]);
  assert.deepEqual(f.open('alice').summary.unread, [done]);
  assert.deepEqual(f.open('bob').summary.unread, []);
  assert.deepEqual(f.open(null).summary.unread, []);
});

test('signing out or switching accounts clears the tray until the new account reports', () => {
  const f = fixture();
  const tray = f.open('alice');
  tray.setUnread('alice', [done]);
  tray.setRuntime([running], [running]);

  tray.setUser(null);
  assert.deepEqual(tray.summary, { unread: [], running: [], waitingForInput: [] });
  assert.deepEqual(f.published.at(-1), tray.summary);

  tray.setUser('alice');
  assert.deepEqual(tray.summary, { unread: [done], running: [], waitingForInput: [] });

  tray.setUser('bob');
  assert.deepEqual(tray.summary.unread, []);
  tray.setUnread('bob', []);
  tray.setUser('alice');
  assert.deepEqual(tray.summary.unread, [], 'Bob now owns the saved list');
});

test('a list saved before accounts were recorded is shown to no one', () => {
  const f = fixture();
  f.values.set('trayUnreadChats', [done]);
  assert.deepEqual(f.open('alice').summary.unread, []);
});
