import assert from 'node:assert/strict';
import test from 'node:test';

import { IssueStore } from '../src/main/issues/issue-store.ts';
import { normalizeIssue } from '../src/main/issues/issue-normalizer.ts';
import { isIssueReported, markIssueReported } from '../src/main/issues/reported-error.ts';
import { createAppIssue, isBlockingIssue } from '../src/shared/app-issues.ts';

test('IssueStore keeps a bounded newest-first ring buffer and dismisses issues', () => {
  const store = new IssueStore(2);
  const seen: string[] = [];
  store.subscribe((event) => seen.push(event.type));

  const first = store.add({ source: 'ipc', message: 'first' });
  const second = store.add({ source: 'runtime', message: 'second' });
  const third = store.add({ source: 'renderer', message: 'third' });

  assert.deepEqual(store.list().map((issue) => issue.id), [third.id, second.id]);
  assert.equal(store.dismiss(first.id), false);
  assert.equal(store.dismiss(second.id), true);
  assert.deepEqual(store.list().map((issue) => issue.id), [third.id]);
  store.clear();
  assert.deepEqual(store.list(), []);
  assert.deepEqual(seen, ['added', 'added', 'added', 'dismissed', 'cleared']);
});

test('normalizeIssue preserves runtime-style envelope fields', () => {
  const error = Object.assign(new Error('boom'), {
    status: 503,
    code: 'migration_failed',
    request_id: 'req_123',
    details: { reason: 'bad migration' },
  });
  const issue = normalizeIssue(error, { source: 'runtime', title: 'Runtime failed' });

  assert.equal(issue.source, 'runtime');
  assert.equal(issue.severity, 'critical');
  assert.equal(issue.title, 'Runtime failed');
  assert.equal(issue.message, 'boom');
  assert.equal(issue.requestId, 'req_123');
  assert.deepEqual((issue.details as Record<string, unknown>).details, { reason: 'bad migration' });
});

test('IssueStore replaces repeated issues with the same dedupe key', () => {
  const store = new IssueStore();

  const first = store.add({
    dedupeKey: 'socket:runtime-connection',
    source: 'socket',
    message: 'first failure',
  });
  const second = store.add({
    dedupeKey: 'socket:runtime-connection',
    source: 'socket',
    message: 'second failure',
  });

  assert.equal(first.id, 'socket:runtime-connection');
  assert.equal(second.id, 'socket:runtime-connection');
  assert.deepEqual(store.list().map((issue) => issue.message), ['second failure']);
});

test('IssueStore can dismiss recovered issues by predicate', () => {
  const store = new IssueStore();
  const seen: string[] = [];
  store.subscribe((event) => seen.push(`${event.type}:${'id' in event ? event.id : ''}`));

  store.add({
    dedupeKey: 'runtime-supervisor:crashed',
    source: 'runtime',
    severity: 'warning',
    message: 'Runtime crashed.',
  });
  store.add({
    dedupeKey: 'runtime-supervisor:repair-required',
    source: 'runtime',
    severity: 'critical',
    message: 'Runtime needs repair.',
  });
  store.add({
    dedupeKey: 'renderer:window-error',
    source: 'renderer',
    severity: 'error',
    message: 'Interface failed.',
  });

  const dismissed = store.dismissMatching((issue) => issue.dedupeKey?.startsWith('runtime-supervisor:') ?? false);

  assert.equal(dismissed, 2);
  assert.deepEqual(store.list().map((issue) => issue.dedupeKey), ['renderer:window-error']);
  assert.deepEqual(seen, [
    'added:',
    'added:',
    'added:',
    'dismissed:runtime-supervisor:repair-required',
    'dismissed:runtime-supervisor:crashed',
  ]);
});

test('only critical issues are blocking banners', () => {
  const runtimeError = createAppIssue({
    source: 'runtime',
    severity: 'error',
    message: 'Chat failed.',
  });
  const runtimeCritical = createAppIssue({
    source: 'runtime',
    severity: 'critical',
    message: 'Runtime cannot start.',
  });
  const networkCritical = createAppIssue({
    source: 'network',
    severity: 'critical',
    message: 'Network disconnected.',
  });

  assert.equal(isBlockingIssue(runtimeError), false);
  assert.equal(isBlockingIssue(runtimeCritical), true);
  assert.equal(isBlockingIssue(networkCritical), true);
});

test('feature-owned errors can suppress duplicate generic IPC issues', () => {
  const original = new Error('host unavailable');
  const reported = markIssueReported(original);

  assert.strictEqual(reported, original);
  assert.equal(isIssueReported(reported), true);
  assert.equal(isIssueReported(new Error('different error')), false);
});
