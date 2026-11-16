import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { createMrChatSession, mrChatSessionKey, pendingMrAction } from '../src/renderer/src/features/mr-hub/lib/mr-chat-session.ts';
import { resetSpaceIntegrationCache } from '../src/renderer/src/lib/space-integration-cache.ts';

const target = { spaceId: 'local', workspaceId: 'repo', chatId: 'same-chat' };
const owner = { accountId: 'alice', runtimeUrl: 'http://runtime.test', generation: 1 };
const context = { projectId: 5, iid: 1, title: 'Selected MR', webUrl: 'https://gitlab.test/team/repo/-/merge_requests/1', sourceBranch: 'fix', targetBranch: 'master' };

test('MR handoffs are isolated by session, Space, workspace and chat without retaining fetched log data', () => {
  const alice = createMrChatSession(new QueryClient()); const bob = createMrChatSession(new QueryClient());
  const key = mrChatSessionKey(target);
  alice.getState().enqueue(target, owner, { ...context, pipelineFailures: 'private log', folderRollup: 'private files' }, 0);
  assert.equal(alice.getState().entries.get(key)?.context.title, 'Selected MR');
  assert.equal(alice.getState().entries.get(key)?.context.pipelineFailures, undefined);
  assert.equal(alice.getState().entries.get(key)?.context.folderRollup, undefined);
  assert.equal(bob.getState().entries.get(key), undefined);
  for (const other of [{ spaceId: 'remote' }, { workspaceId: 'other-repo' }, { chatId: 'other-chat' }]) {
    assert.equal(alice.getState().entries.get(mrChatSessionKey({ ...target, ...other })), undefined);
  }
});

test('pending actions are one-shot and cannot be revived by returning to a superseded selection', () => {
  const store = createMrChatSession(new QueryClient()); const key = mrChatSessionKey(target);
  let selected = true;
  store.getState().enqueue(target, owner, context, 0, { action: 'review', isCurrent: () => selected });
  const first = store.getState().entries.get(key)!;
  assert.equal(pendingMrAction(first, owner), 'review');
  assert.equal(pendingMrAction(first, { ...owner, accountId: 'bob' }), null);
  assert.equal(pendingMrAction(first, { ...owner, generation: 2 }), null);
  assert.equal(pendingMrAction(first, { ...owner, runtimeUrl: 'http://replacement.test' }), null);
  selected = false;
  assert.equal(pendingMrAction(first, owner), null);
  store.getState().enqueue(target, owner, context, 0, { action: 'fix', isCurrent: () => true });
  assert.equal(store.getState().consume(key, first), false, 'An older runner cannot consume a newer action');
  const next = store.getState().entries.get(key)!;
  assert.equal(store.getState().consume(key, next), true);
  assert.equal(store.getState().consume(key, next), false, 'StrictMode or another pane must not send twice');
  assert.equal(pendingMrAction(store.getState().entries.get(key)!, owner), null);
  assert.equal(store.getState().entries.get(key)?.context.title, 'Selected MR', 'The reference remains for a warm return');
});

test('MR session references are bounded and removed projects are pruned', () => {
  const store = createMrChatSession(new QueryClient());
  for (let n = 0; n < 101; n++) store.getState().enqueue({ ...target, chatId: String(n) }, owner, context, 0);
  assert.equal(store.getState().entries.size, 100);
  assert.equal(store.getState().entries.has(mrChatSessionKey({ ...target, chatId: '0' })), false);
  store.getState().prune([{ id: 'local', workspaceIds: ['different-project'] }]);
  assert.equal(store.getState().entries.size, 0);
});

test('a delayed pending action expires while its MR reference stays available', t => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const store = createMrChatSession(new QueryClient()); const key = mrChatSessionKey(target);
  store.getState().enqueue(target, owner, context, 0, { action: 'review', isCurrent: () => true });
  const entry = store.getState().entries.get(key)!;
  assert.equal(pendingMrAction(entry, owner), 'review');
  now += 31_000;
  assert.equal(pendingMrAction(entry, owner), null);
  assert.equal(store.getState().entries.get(key)?.context.title, 'Selected MR');
});

test('GitLab retirement revokes consumption and late enqueue without deleting another Space reference', async t => {
  const client = new QueryClient(); t.after(() => client.clear());
  const store = createMrChatSession(client);
  const key = mrChatSessionKey(target);
  const remote = { ...target, spaceId: 'remote' };
  store.getState().enqueue(target, owner, context, 0, { action: 'review', isCurrent: () => true });
  store.getState().enqueue(remote, owner, { ...context, title: 'Remote MR' }, 0);
  const old = store.getState().entries.get(key)!;
  const reset = resetSpaceIntegrationCache(client, { accountId: owner.accountId, spaceId: target.spaceId, service: 'gitlab' });
  assert.equal(store.getState().consume(key, old), false, 'Credential retirement must reject an already-captured action before any React render');
  await reset;
  store.getState().pruneCredentials();
  assert.equal(store.getState().entries.has(key), false);
  assert.equal(store.getState().entries.get(mrChatSessionKey(remote))?.context.title, 'Remote MR');
  store.getState().enqueue(target, owner, context, 0, { action: 'review', isCurrent: () => true });
  assert.equal(store.getState().entries.has(key), false, 'A late old launch cannot recreate the retired reference');
  store.getState().enqueue(target, owner, { ...context, title: 'New identity MR' }, 1, { action: 'fix', isCurrent: () => true });
  const current = store.getState().entries.get(key)!;
  assert.equal(pendingMrAction(current, owner), 'fix');
  await resetSpaceIntegrationCache(client, { accountId: owner.accountId, spaceId: target.spaceId, service: 'harness' });
  store.getState().pruneCredentials();
  assert.equal(store.getState().entries.get(key), current, 'Harness retirement does not remove a GitLab reference');
  assert.equal(store.getState().consume(key, current), true);
});
