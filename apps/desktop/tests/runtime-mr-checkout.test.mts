import assert from 'node:assert/strict';
import test from 'node:test';
import { configureRuntimeAuthToken } from 'cairnly-runtime-bindings/node';
import { MrCheckoutService } from '../src/main/services/git/checkout-mr.ts';
import { RuntimeHostGitTransport } from '../src/main/services/git/runtime.ts';

const request = { projectId: 42, mrIid: 7, cloneUrl: 'https://gitlab.test/group/repo.git', sourceBranch: 'feature', token: 'fake-private-token' };
const checkoutId = 'a'.repeat(64);
const created = { projectId: 42, mrIid: 7, cloneUrl: request.cloneUrl, checkoutId, workspaceId: 'runtime-ws', worktreePath: '/runtime/mr-checkouts/wt/repo-42-7', cacheRepoPath: '/runtime/cache', exists: true, ref: 'refs/remotes/cairnly/mr-7', fetchedFrom: 'mr-ref', warnings: [] };

function ownedFixture(t: any) {
  const local = { connected: true, runtimeUrl: 'http://owned-local.test', generation: 1 };
  const remote = { id: 'ssh-host', connected: true, runtimeUrl: 'http://owned-ssh.test', generation: 1 };
  let session = 1;
  const connects: string[] = [];
  const calls: Request[] = [];
  const orchestrator = {
    getLocalRuntimeUrl: () => local.runtimeUrl,
    getLocalRuntimeConnection: () => local,
    isRuntimeTrulyReady: () => local.connected,
    assertExperimentalFeatureEnabled() {},
    captureWorkspaceAttachmentScope(_kind: string, accountId: string) {
      if (accountId !== 'alice') throw new Error('Account was superseded');
      const captured = session;
      return () => captured === session;
    },
  };
  const ssh = { listHosts: () => [remote], connectHost: async (id: string) => { connects.push(id); remote.connected = true; return remote; } };
  const fetch = t.mock.method(globalThis, 'fetch', async (input: Request) => { calls.push(input.clone()); return Response.json(created); });
  const service = new MrCheckoutService(new RuntimeHostGitTransport(orchestrator as any, ssh as any), '/old-app/mr-checkouts');
  return { service, local, remote, calls, fetch, connects, changeAccount: () => { session++; } };
}

test('queued checkout mutations cannot reconnect a retired Space or use a replacement account or daemon', async t => {
  const f = ownedFixture(t);
  const owner = { accountId: 'alice', runtimeUrl: f.local.runtimeUrl, generation: 1 };
  for (const malformed of [undefined, null, { ...owner, generation: NaN }, { ...owner, generation: -1 }, { ...owner, accountId: '' }]) {
    await assert.rejects(f.service.start({ ...request, owner: malformed } as any), /owner.*invalid/);
  }
  for (const stale of [{ ...owner, accountId: 'bob' }, { ...owner, generation: 0 }, { ...owner, runtimeUrl: 'http://retired.test' }]) {
    await assert.rejects(f.service.start({ ...request, owner: stale } as any), /superseded/);
  }
  f.remote.connected = false;
  await assert.rejects(f.service.start({ ...request, owner: { ...owner, runtimeUrl: f.remote.runtimeUrl } } as any, f.remote.id), /disconnected|superseded/);
  assert.deepEqual(f.connects, [], 'A stale checkout is not a reconnect request');
  assert.equal(f.calls.length, 0, 'No credentials or mutation reach a superseded Runtime');
  f.local.generation++;
  await assert.rejects(f.service.cleanup(checkoutId, undefined, owner), /superseded/);
  assert.equal(f.calls.length, 0, 'Removal cannot cross a same-address daemon replacement');
});

test('checkout ownership is rechecked after resolution and completed work is not retried or removed', async t => {
  const f = ownedFixture(t);
  const owner = { accountId: 'alice', runtimeUrl: f.local.runtimeUrl, generation: 1 };
  const queued = f.service.start({ ...request, owner } as any);
  f.changeAccount();
  await assert.rejects(queued, /superseded/);
  assert.equal(f.calls.length, 0);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  f.fetch.mock.mockImplementationOnce(async (input: Request) => { f.calls.push(input.clone()); await gate; return Response.json(created); });
  const running = f.service.start({ ...request, owner } as any);
  await new Promise(resolve => setImmediate(resolve));
  f.local.generation++;
  finish();
  await assert.rejects(running, /completed.*original|superseded/);
  assert.equal(f.calls.length, 1, 'Already-dispatched work stays on its original Runtime, without cleanup or retry');
  assert.equal((await f.calls[0].json()).owner, undefined, 'UI owner metadata is not sent to the Runtime Git API');
});

test('MR operations resolve the selected Runtime each time and use opaque IDs for cleanup', async (t) => {
  const f = ownedFixture(t);
  f.local.runtimeUrl = 'http://mr-one.test';
  f.remote.runtimeUrl = 'http://mr-ssh.test';
  const owner = { accountId: 'alice', runtimeUrl: f.local.runtimeUrl, generation: 1 };
  const calls: Array<{ host: string; path: string; body: any; auth: string | null }> = [];
  configureRuntimeAuthToken('one', f.local.runtimeUrl);
  configureRuntimeAuthToken('two', 'http://mr-two.test');
  configureRuntimeAuthToken('ssh', 'http://mr-ssh.test');
  f.fetch.mock.mockImplementation(async (req: Request) => {
    const url = new URL(req.url);
    calls.push({ host: url.host, path: url.pathname, body: await req.json(), auth: req.headers.get('Authorization') });
    if (url.pathname.endsWith('/remove')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(url.pathname.endsWith('/list') ? [created] : created), { headers: { 'Content-Type': 'application/json' } });
  });
  assert.deepEqual(await f.service.start({ ...request, owner }), created);
  f.local.runtimeUrl = 'http://mr-two.test';
  assert.deepEqual(await f.service.list(undefined, request.cloneUrl), [created]);
  const remoteOwner = { ...owner, runtimeUrl: f.remote.runtimeUrl };
  await f.service.start({ ...request, owner: remoteOwner }, 'ssh-host');
  await f.service.cleanup(checkoutId, 'ssh-host', remoteOwner);
  assert.deepEqual(f.connects, [], 'Repository operations use verified connections without reconnecting');
  assert.deepEqual(calls.map(c => c.host), ['mr-one.test', 'mr-two.test', 'mr-ssh.test', 'mr-ssh.test']);
  assert.deepEqual(calls.map(c => c.auth), ['Bearer one', 'Bearer two', 'Bearer ssh', 'Bearer ssh']);
  assert.equal(calls[0].body.legacyRoot, '/old-app/mr-checkouts');
  assert.deepEqual(calls[1].body, { cloneUrl: request.cloneUrl, legacyRoot: '/old-app/mr-checkouts' });
  assert.equal(calls[2].body.legacyRoot, undefined);
  assert.deepEqual(calls[3].body, { checkoutId });
  assert.equal(calls[3].path, '/api/git/mr-checkouts/remove');
});

test('uncertain MR mutation responses are not retried and disconnected runtimes have no native fallback', async (t) => {
  const f = ownedFixture(t);
  const owner = { accountId: 'alice', runtimeUrl: f.local.runtimeUrl, generation: 1 };
  f.fetch.mock.mockImplementation(async () => Response.json({ detail: 'result uncertain; checkout preserved' }, { status: 503 }));
  await assert.rejects(f.service.start({ ...request, owner }), /uncertain/);
  assert.equal(f.fetch.mock.callCount(), 1);
  await assert.rejects(f.service.cleanup(checkoutId, undefined, owner), /uncertain/);
  assert.equal(f.fetch.mock.callCount(), 2);
  f.remote.connected = false;
  await assert.rejects(f.service.start({ ...request, owner: { ...owner, runtimeUrl: f.remote.runtimeUrl } }, 'ssh-host'), /disconnected/);
  await assert.rejects(f.service.list('ssh-host'), /disconnected/);
  assert.equal(f.fetch.mock.callCount(), 2);
});
