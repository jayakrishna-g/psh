import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppIssue } from '../src/shared/app-issues.ts';

const { applyIssueEvent } = await import('../src/renderer/src/features/issues/issue-store.tsx');

const issue = (id: string, extra: Partial<AppIssue> = {}): AppIssue => ({
  id, source: 'runtime', severity: 'error', title: 'Runtime', message: 'down', retryable: true,
  createdAt: '2026-10-20T00:00:00.000Z', actions: [], ...extra,
} as AppIssue);

test('an issue event that changes nothing keeps the same list, so no surface re-renders', () => {
  const list = [issue('a', { dedupeKey: 'runtime' }), issue('b')];
  assert.equal(applyIssueEvent(list, { type: 'dismissed', id: 'gone' }), list);
  assert.equal(applyIssueEvent(list, { type: 'added', issue: issue('a', { dedupeKey: 'runtime' }) }), list);
  const empty: AppIssue[] = [];
  assert.equal(applyIssueEvent(empty, { type: 'cleared' }), empty);
});

test('an issue event that changes something gives a new list', () => {
  const list = [issue('a', { dedupeKey: 'runtime' }), issue('b')];
  assert.deepEqual(applyIssueEvent(list, { type: 'dismissed', id: 'a' }).map((entry) => entry.id), ['b']);
  const raisedAgain = issue('c', { dedupeKey: 'runtime', createdAt: '2026-10-20T00:01:00.000Z' });
  assert.deepEqual(applyIssueEvent(list, { type: 'added', issue: raisedAgain }).map((entry) => entry.id), ['c', 'b']);
  assert.deepEqual(applyIssueEvent([issue('b'), issue('a')], { type: 'added', issue: issue('a') }).map((entry) => entry.id), ['a', 'b'],
    'the same issue further down moves to the top');
  assert.deepEqual(applyIssueEvent(list, { type: 'cleared' }), []);
});
