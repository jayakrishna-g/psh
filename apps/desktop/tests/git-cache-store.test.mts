import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { gitQueryOptions, clearGitWorkspace, invalidateGitWorkspace } from '../src/renderer/src/features/git/state/git-queries.ts';

const electronAPI: Record<string, any> = {};
Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI } });
const status = (branch: string) => ({ is_repo: true, branch, files: [] });
const options = (url = 'http://one.test') => ({ ...gitQueryOptions('ws', url, 'status'), retry: false as const, gcTime: Infinity });
function client(t: test.TestContext) {
  const result = new QueryClient();
  t.after(() => result.clear());
  return result;
}

test('Git query consumers coalesce concurrent requests', async (t) => {
  const cache = client(t);
  let complete!: (value: ReturnType<typeof status>) => void;
  let calls = 0;
  electronAPI.gitStatus = () => { calls++; return new Promise((resolve) => { complete = resolve; }); };
  const reads = Array.from({ length: 50 }, () => cache.fetchQuery(options()));
  complete(status('main'));
  await Promise.all(reads);
  assert.equal(calls, 1);
});

test('an unavailable Runtime preserves the prior query data and exposes the read failure', async (t) => {
  const cache = client(t);
  electronAPI.gitStatus = async () => status('main');
  await cache.fetchQuery(options());
  electronAPI.gitStatus = async () => { throw new Error('Runtime unavailable'); };
  await cache.invalidateQueries({ queryKey: ['git', 'ws'] });
  await assert.rejects(cache.fetchQuery(options()), /unavailable/);
  const state = cache.getQueryState(options().queryKey);
  assert.equal(state?.status, 'error');
  assert.equal((state?.data as any).branch, 'main');
  assert.match(String(state?.error), /unavailable/);
});

test('an old endpoint response cannot overwrite the new Runtime generation', async (t) => {
  const cache = client(t);
  let completeOld!: (value: ReturnType<typeof status>) => void;
  electronAPI.gitStatus = () => new Promise((resolve) => { completeOld = resolve; });
  const old = cache.fetchQuery(options());
  electronAPI.gitStatus = async () => status('new-host');
  await cache.fetchQuery(options('http://two.test'));
  completeOld(status('old-host'));
  await old;
  assert.equal(cache.getQueryData(options('http://two.test').queryKey)?.branch, 'new-host');
  assert.equal(cache.getQueryData(options().queryKey)?.branch, 'old-host');
});

test('workspace removal cancels pending reads before the same ID can be reused', async (t) => {
  const cache = client(t);
  let completeOld!: (value: ReturnType<typeof status>) => void;
  electronAPI.gitStatus = () => new Promise((resolve) => { completeOld = resolve; });
  const old = cache.fetchQuery(options()).catch(() => undefined);
  clearGitWorkspace(cache, 'ws');
  electronAPI.gitStatus = async () => status('replacement');
  await cache.fetchQuery(options());
  completeOld(status('removed'));
  await old;
  assert.equal(cache.getQueryData(options().queryKey)?.branch, 'replacement');
});

test('mutations invalidate Git and identity queries across endpoint generations', async (t) => {
  const cache = client(t);
  electronAPI.gitStatus = async () => status('main');
  await cache.fetchQuery(options());
  await cache.fetchQuery(options('http://two.test'));
  cache.setQueryData(['workspace-git-identities', 'runtime'], { ws: { branch: 'main' } });
  await invalidateGitWorkspace(cache, 'ws');
  assert.equal(cache.getQueryState(options().queryKey)?.isInvalidated, true);
  assert.equal(cache.getQueryState(options('http://two.test').queryKey)?.isInvalidated, true);
  assert.equal(cache.getQueryState(['workspace-git-identities', 'runtime'])?.isInvalidated, true);
});
