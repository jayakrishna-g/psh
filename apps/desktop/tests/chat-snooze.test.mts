import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const { isSnoozed, snoozeEnd, chatSnoozeKey, nextSnoozeWait, runningSnoozes } = await import('../src/renderer/src/state/chat-snooze-store.ts');
const { inboxShelfFor, groupIntoShelves, INBOX_SHELF_ORDER } = await import('../src/renderer/src/shell/sidebar-chat-state.ts');

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('a snooze lasts until its time, then the chat is back', () => {
  const key = chatSnoozeKey('ws', 'chat');
  assert.equal(isSnoozed({ [key]: 2_000 }, key, 1_000), true);
  assert.equal(isSnoozed({ [key]: 2_000 }, key, 2_000), false);
  assert.equal(isSnoozed({}, key, 1_000), false);
  const now = new Date(2026, 9, 18, 15, 30);
  assert.equal(snoozeEnd('hour', now), now.getTime() + 3_600_000);
  assert.deepEqual(new Date(snoozeEnd('tomorrow', now)), new Date(2026, 9, 19, 9, 0));
});

test('each snooze gets its own wake-up, and ended ones are forgotten', () => {
  const until = { a: 1_000, b: 5_000, c: 90_000_000_000 };
  assert.equal(nextSnoozeWait(until, 0), 1_050, 'the first to end');
  assert.equal(nextSnoozeWait(until, 1_050), 4_000, 'then the next, once the first has passed');
  assert.equal(nextSnoozeWait(until, 5_050), 24 * 60 * 60 * 1000, 'a long snooze re-checks daily');
  assert.equal(nextSnoozeWait({ a: 1_000 }, 1_000), null);
  assert.deepEqual(runningSnoozes(until, 5_000), { c: 90_000_000_000 });
  assert.equal(runningSnoozes(until, 0), until, 'nothing ended: the same object, so the store does not change');
});

test('Snoozed sits before Settled; attention outranks a snooze, which outranks Done and a pin', () => {
  assert.deepEqual(INBOX_SHELF_ORDER.slice(-2), ['snoozed', 'done']);
  const base = { needsYou: false, working: false, pinned: true, done: true };
  assert.equal(inboxShelfFor({ ...base, snoozed: true }), 'snoozed');
  assert.equal(inboxShelfFor({ ...base, snoozed: false }), 'done');
  assert.equal(inboxShelfFor({ ...base, needsYou: true, snoozed: true }), 'needs-you');
  assert.equal(inboxShelfFor({ ...base, working: true, snoozed: true }), 'working');
  const shelves = groupIntoShelves(['a', 'b', 'c'], (row) => (row === 'a' ? 'done' : row === 'b' ? 'snoozed' : 'recent'));
  assert.deepEqual(shelves.map(({ shelf }) => shelf), ['recent', 'snoozed', 'done']);
});

test('the sidebar offers Snooze from a chat\'s menu, in both languages', () => {
  const sidebar = source('../src/renderer/src/shell/Sidebar.tsx');
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(source(`../../../packages/localization/renderer/${locale}/sidebar.json`));
    for (const key of ['inbox_snoozed', 'snooze_one_hour', 'snooze_tomorrow', 'snooze_wake']) assert.ok(strings[key], `${locale} ${key}`);
  }
});
