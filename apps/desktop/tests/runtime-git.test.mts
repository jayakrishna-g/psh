import assert from 'node:assert/strict';
import test from 'node:test';
import { configureRuntimeAuthToken } from 'cairnly-runtime-bindings/node';
import { RuntimeGitTransport } from '../src/main/services/git/runtime.ts';
import { GitStatusReader } from '../src/main/services/git/status.ts';
import { GitIndexService } from '../src/main/services/git/index-service.ts';
import { GitDiffReader } from '../src/main/services/git/diff.ts';
import { GitBranchService } from '../src/main/services/git/branch.ts';
import { WorkspaceRepositoryIdentityService } from '../src/main/services/git/repository-identity.ts';
import { GitShipService } from '../src/main/services/git/ship.ts';
import { RuntimeGitClient } from 'cairnly-runtime-bindings/git';

test('history scope defaults to auto and stays explicit across pages', async t => {
  const urls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => { urls.push(new URL(request.url)); return json({}); });
  const client = new RuntimeGitClient('http://graph.test', 'ws', 'nested');
  await client.graph();
  await client.graph(20, 40, 'all');
  assert.equal(urls[0].searchParams.get('scope'), 'auto');
  assert.equal(urls[1].searchParams.get('scope'), 'all');
  assert.equal(urls[1].searchParams.get('skip'), '40');
  assert.equal(urls[1].searchParams.get('repositoryPath'), 'nested');
});

test('repository discovery sends bounded depth and explicit scan preferences', async (t) => {
  const urls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => { urls.push(new URL(request.url)); return json({}); });
  const client = new RuntimeGitClient('http://discovery.test', 'ws');
  await client.repositories({ maxDepth: 2, ignoredFolders: ['node_modules', 'vendor'], scanRepositories: ['packages/server', 'other repo'] });
  assert.equal(urls[0].searchParams.get('maxDepth'), '2');
  assert.deepEqual(urls[0].searchParams.getAll('ignoredFolders'), ['node_modules', 'vendor']);
  assert.deepEqual(urls[0].searchParams.getAll('scanRepositories'), ['packages/server', 'other repo']);
  await client.repositories({ ignoredFolders: [] });
  assert.deepEqual(urls[1].searchParams.getAll('ignoredFolders'), ['']);
});

test('selected repository and index area survive every source-control request', async (t) => {
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    requests.push(request.clone());
    return request.method === 'POST' ? new Response(null, { status: 204 }) : json({});
  });
  const client = new RuntimeGitClient('http://git-selection.test', 'ws', 'packages/second repo');
  await client.status();
  await client.stage(['same.txt']);
  await client.filePatch('same.txt', 'M', false, 'HEAD', 'staged');
  await client.discard([{ path: 'same.txt', status: 'M' }], 'unstaged');
  assert.ok(requests.every(request => new URL(request.url).searchParams.get('repositoryPath') === 'packages/second repo'));
  assert.equal(new URL(requests[2].url).searchParams.get('area'), 'staged');
  assert.equal((await requests[3].json()).area, 'unstaged');
});

const local = { kind: 'local' as const, workspaceId: 'ws /#one', path: '/must-not-be-used' };
const remote = { ...local, kind: 'ssh' as const, sshOpts: { host: 'unused', user: 'unused' } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});
const status = { is_repo: true, branch: 'main', files: [], ahead: 2, behind: 1, upstream: 'origin/main' };

test('local and SSH Git operations resolve fresh endpoints, encoded IDs, and endpoint-scoped auth', async (t) => {
  let runtimeUrl = 'http://git-one.test';
  configureRuntimeAuthToken('one', runtimeUrl);
  configureRuntimeAuthToken('two', 'http://git-two.test');
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => { requests.push(request); return json(status); });
  const reader = new GitStatusReader(new RuntimeGitTransport(async () => ({ connected: true, runtimeUrl })));
  assert.equal((await reader.status(local)).branch, 'main');
  runtimeUrl = 'http://git-two.test';
  assert.deepEqual(await reader.branchInfo(remote), { branch: 'main', ahead: 2, behind: 1, upstream: 'origin/main' });
  assert.deepEqual(requests.map((r) => r.headers.get('Authorization')), ['Bearer one', 'Bearer two']);
  assert.deepEqual(requests.map((r) => new URL(r.url).host), ['git-one.test', 'git-two.test']);
  assert.equal(new URL(requests[0].url).pathname, '/api/workspaces/ws%20%2F%23one/git/status');
  assert.ok(requests.every((r) => r.headers.has('X-Cairnly-Client-Version')));
});

test('disconnection and Runtime errors cannot become empty repositories or native Git calls', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => json({ detail: 'Git directory is inaccessible' }, 409));
  const runtime = new RuntimeGitTransport(async () => ({ connected: false, runtimeUrl: null }));
  for (const target of [local, remote]) {
    await assert.rejects(new GitStatusReader(runtime).status(target), /disconnected/);
    await assert.rejects(new GitStatusReader(runtime).branchInfo(target), /disconnected/);
    await assert.rejects(new GitBranchService(runtime).branches(target), /disconnected/);
    await assert.rejects(new GitIndexService(runtime).stage(target, ['file']), /disconnected/);
  }
  assert.equal(fetch.mock.callCount(), 0);
  const connected = new RuntimeGitTransport(async () => ({ connected: true, runtimeUrl: 'http://git-error.test' }));
  await assert.rejects(new GitStatusReader(connected).status(local), /inaccessible/);
});

test('Git mutations use typed JSON bodies, preserve literal paths/patches, and do not retry', async (t) => {
  const bodies: Array<{ path: string; body: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    bodies.push({ path: new URL(request.url).pathname.split('/').at(-1)!, body: await request.json() });
    if (request.url.includes('/commit')) return json({ detail: 'Commit result uncertain' }, 503);
    return new Response(null, { status: 204 });
  });
  const client = new RuntimeGitTransport(async () => ({ connected: true, runtimeUrl: 'http://git-mutate.test' }));
  const index = new GitIndexService(client);
  const files = ['a\nb.txt', ':(glob)*', 'with space.cpp'];
  const patch = 'diff --git a/a b/a\n@@ -1 +1 @@\n-a\n+b\n';
  await index.stage(remote, files);
  await index.unstage(remote, files);
  await index.unstageHunk(remote, patch);
  await assert.rejects(index.commit(remote, { message: 'test' }), /uncertain/);
  assert.deepEqual(bodies, [
    { path: 'stage', body: { files } }, { path: 'unstage', body: { files } },
    { path: 'hunk', body: { patch, reverse: true } }, { path: 'commit', body: { message: 'test' } },
  ]);
});

test('diff options and strict ignored-file status stay explicit over the transport', async (t) => {
  const requests: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    requests.push(new URL(request.url));
    return json({ patch: '+changed', ...status });
  });
  const runtime = new RuntimeGitTransport(async () => ({ connected: true, runtimeUrl: 'http://git-diff.test' }));
  assert.equal(await new GitDiffReader(runtime).filePatch(local, 'a #?\n.cpp', 'M', true, 'origin/main'), '+changed');
  await new GitStatusReader(runtime).statusStrict(local);
  assert.equal(requests[0].searchParams.get('path'), 'a #?\n.cpp');
  assert.equal(requests[0].searchParams.get('comparisonRef'), 'origin/main');
  assert.equal(requests[0].searchParams.get('fullContext'), 'true');
  assert.equal(requests[1].searchParams.get('includeIgnored'), 'true');
});

test('repository discovery batches by Runtime authority and refuses unavailable identity', async (t) => {
  const groups: string[][] = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    const { workspaceIds } = await request.json();
    groups.push(workspaceIds);
    return json({ repositories: [], workspaces: workspaceIds.map((workspaceId: string) => ({
      workspaceId, identity: null, error: workspaceId === 'bad' ? 'Repository unavailable' : null,
    })) });
  });
  const runtime = new RuntimeGitTransport(async (id) => ({ connected: true, runtimeUrl: `http://${id === 'ssh' ? 'remote' : 'local'}.test` }));
  const identity = new WorkspaceRepositoryIdentityService(runtime);
  assert.deepEqual(await identity.refreshMany(['a', 'b', 'ssh', 'a']), { a: null, b: null, ssh: null });
  assert.deepEqual(groups.map((g) => g.sort()).sort(), [['a', 'b'], ['ssh']]);
  await assert.rejects(identity.refreshMany(['bad']), /unavailable/);
});


test('Explorer uses workspace paths without rewriting Git action paths', async () => {
  const { workspaceGitFilesByPath } = await import('../src/renderer/src/features/files/lib/git-status.ts');
  const outside = { path: 'same.txt', workspacePath: null, status: 'D' as const };
  const inside = { path: 'packages/app/same.txt', workspacePath: 'same.txt', status: 'M' as const };
  const files = workspaceGitFilesByPath([inside, outside]);
  assert.equal(files.size, 1);
  assert.equal(files.get('same.txt'), inside);
  assert.equal(files.get('same.txt')?.path, 'packages/app/same.txt');
});

test('combined ship runs once on the resolved Runtime and the next operation resolves fresh authority', async (t) => {
  let runtimeUrl = 'http://ship-one.test';
  let resolutions = 0;
  configureRuntimeAuthToken('ship-one', runtimeUrl);
  configureRuntimeAuthToken('ship-two', 'http://ship-two.test');
  const requests: Array<{ url: URL; auth: string | null; body: unknown }> = [];
  const result = { action: 'commit_push_mr', pushed: true, commitSha: 'abcdef', steps: [], mergeRequestUrl: 'https://gitlab.test/mr/1' };
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    requests.push({ url: new URL(request.url), auth: request.headers.get('Authorization'), body: await request.json() });
    runtimeUrl = 'http://ship-two.test';
    return json(result);
  });
  const ship = new GitShipService(new RuntimeGitTransport(async () => {
    resolutions += 1;
    return { connected: true, runtimeUrl };
  }));
  const body = {
    action: 'commit_push_mr' as const, commitMessage: 'Ship change', files: ['a\nb.cpp'], all: false,
    push: { remote: 'origin', setUpstream: true },
    mergeRequest: { title: 'Ship change', description: 'Body', draft: false },
  };
  assert.deepEqual(await ship.run(remote, body), result);
  assert.equal(resolutions, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, '/api/workspaces/ws%20%2F%23one/git/ship');
  assert.deepEqual(requests[0].body, body);
  await ship.run(local, { action: 'push' });
  assert.equal(resolutions, 2);
  assert.deepEqual(requests.map((r) => [r.url.host, r.auth]), [
    ['ship-one.test', 'Bearer ship-one'], ['ship-two.test', 'Bearer ship-two'],
  ]);
});

test('ship errors retain partial results without retry and disconnected hosts never execute', async (t) => {
  const partial = { action: 'commit_push', commitSha: 'abcdef', pushed: false, steps: [] };
  const fetch = t.mock.method(globalThis, 'fetch', async () => json({
    code: 'git_ship_failed', message: 'Push failed after commit', details: { gitShipResult: partial },
  }, 503));
  const connected = new GitShipService(new RuntimeGitTransport(async () => ({ connected: true, runtimeUrl: 'http://ship-error.test' })));
  await assert.rejects(connected.run(remote, { action: 'commit_push' }), (error: any) => {
    assert.equal(error.message, 'Push failed after commit');
    assert.deepEqual(error.details.gitShipResult, partial);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 1);
  const disconnected = new GitShipService(new RuntimeGitTransport(async () => ({ connected: false, runtimeUrl: null })));
  await assert.rejects(disconnected.run(local, { action: 'commit' }), /disconnected/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('repository catalogs reject non-string workspace IDs before resolving a Runtime', async () => {
  let resolved = 0;
  const service = new WorkspaceRepositoryIdentityService(new RuntimeGitTransport(async () => {
    resolved++;
    return { connected: true, runtimeUrl: 'http://unused.test' };
  }));
  for (const ids of [[123], [null], [''], {}, ['valid', {}]]) {
    await assert.rejects(() => service.statesMany(ids as string[]), /workspace IDs/);
  }
  assert.equal(resolved, 0);
});

test('create-and-switch requests one atomic Runtime operation', async t => {
  const bodies: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    bodies.push(await request.json());
    assert.ok(new URL(request.url).pathname.endsWith('/branches'));
    return new Response(null, { status: 204 });
  });
  await new RuntimeGitClient('http://branch.test', 'ws').createBranch('new', 'HEAD', true);
  assert.deepEqual(bodies, [{ branch: 'new', baseRef: 'HEAD', checkout: true }]);
});
