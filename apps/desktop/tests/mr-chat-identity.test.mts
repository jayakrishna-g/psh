import assert from 'node:assert/strict';
import test from 'node:test';
import { findMrWorkspace, mrChatKey } from '../src/renderer/src/features/mr-hub/lib/mr-chat-identity.ts';

test('MR chat keys include repository and destination, without credentials', () => {
  const mr = { project_id: 42, iid: 7, http_url_to_repo: 'https://oauth2:fake-token@gitlab.test/group/repo.git' };
  const key = mrChatKey(mr);
  assert.doesNotMatch(key, /fake-token|oauth2/);
  assert.notEqual(key, mrChatKey({ ...mr, http_url_to_repo: 'https://other.test/group/repo.git' }));
  assert.notEqual(key, mrChatKey(mr, 'ssh-host'));
  assert.equal(key, mrChatKey({ ...mr, http_url_to_repo: 'git@gitlab.test:group/repo.git' }));
});

test('workspace discovery uses the Runtime-resolved path instead of ambiguous MR number suffixes', () => {
  const workspaces = [
    { id: 'legacy', workspace_root: '/old/mr-checkouts/wt/42-7' },
    { id: 'current', workspace_root: '/runtime/mr-checkouts/wt/abc-42-7' },
  ] as any;
  assert.equal(findMrWorkspace(workspaces), null);
  assert.equal(findMrWorkspace(workspaces, '/missing/mr-checkouts/wt/42-7'), null);
  assert.equal(findMrWorkspace(workspaces, '/runtime/mr-checkouts/wt/abc-42-7')?.id, 'current');
  assert.equal(findMrWorkspace(workspaces, '/old/mr-checkouts/wt/42-7')?.id, 'legacy');
});
