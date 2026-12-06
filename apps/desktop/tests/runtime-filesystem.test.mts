import assert from 'node:assert/strict';
import test from 'node:test';
import { configureRuntimeAuthToken } from 'cairnly-runtime-bindings/node';
import { RuntimeFileSystemProvider } from '../src/main/services/filesystem/runtime.ts';
import { FsRangeNotSatisfiableError } from '../src/main/services/filesystem/errors.ts';
import { isIssueReported } from '../src/main/issues/reported-error.ts';

const scope = { kind: 'workspace' as const, workspaceId: 'ws_transport' };
const path = 'src/special #?.cpp';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

test('transient index and directory failures are owned by the file UI, then recover', async (t) => {
  let online = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!online) throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    return json({ root: '/unused', paths: ['recovered.ts'], entries: [] });
  });
  const provider = new RuntimeFileSystemProvider('/unused', scope.workspaceId,
    async () => ({ connected: true, runtimeUrl: 'http://runtime.test' }), { kind: 'local' });
  for (const read of [
    () => provider.indexWorkspace({ workspaceId: scope.workspaceId, includeHidden: false, limit: 25000 }),
    () => provider.listChildren({ scope, path: '', includeHidden: true, limit: 25000 }),
  ]) {
    await assert.rejects(read(), (error: Error) => {
      assert.equal(isIssueReported(error), true, 'background reads must not produce global IPC banners');
      assert.doesNotMatch(error.message, /http:\/\/|\/api\/workspaces/);
      assert.ok(error.cause, 'retain the transport cause for the main-process log');
      assert.match(error.stack ?? '', /Caused by: NetworkError:.*http:\/\/runtime.test/);
      return true;
    });
  }
  online = true;
  assert.deepEqual((await provider.indexWorkspace({ workspaceId: scope.workspaceId })).paths, ['recovered.ts']);
  assert.deepEqual((await provider.listChildren({ scope, path: '' })).entries, []);
});

test('file writes and Runtime HTTP errors are not suppressed or replayed', async (t) => {
  let transportFailure = true;
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    if (transportFailure) throw new TypeError('fetch failed');
    return json({ code: 'internal_error', message: 'Runtime failed', request_id: 'req_files' }, 500);
  });
  const provider = new RuntimeFileSystemProvider('/unused', scope.workspaceId,
    async () => ({ connected: true, runtimeUrl: 'http://runtime.test' }), { kind: 'local' });
  await assert.rejects(provider.writeFile({ scope, path, content: 'changed', expectedRevision: 'old' }), (error: Error) => {
    assert.equal(isIssueReported(error), false);
    assert.equal(error.name, 'NetworkError');
    return true;
  });
  assert.equal(requests, 1, 'never retry a potentially completed write');
  transportFailure = false;
  await assert.rejects(provider.listChildren({ scope, path: '' }), (error: Error & { request_id: string }) => {
    assert.equal(isIssueReported(error), false);
    assert.equal(error.request_id, 'req_files');
    return true;
  });
  assert.equal(requests, 2);
});

test('Runtime provider resolves each endpoint and uses its own auth token', async (t) => {
  let runtimeUrl = 'http://runtime-one.test';
  configureRuntimeAuthToken('token-one', runtimeUrl);
  configureRuntimeAuthToken('token-two', 'http://runtime-two.test');
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    requests.push(request);
    return json({
      path,
      kind: 'text',
      content: 'int main() {}',
      revision: 'base',
    });
  });
  const provider = new RuntimeFileSystemProvider(
    '/unused-local-root',
    scope.workspaceId,
    async () => ({ connected: true, runtimeUrl }),
    { kind: 'local' },
  );
  await provider.previewFile({ scope, path });
  runtimeUrl = 'http://runtime-two.test';
  await provider.previewFile({ scope, path });
  assert.deepEqual(
    requests.map((request) => request.headers.get('Authorization')),
    ['Bearer token-one', 'Bearer token-two'],
  );
  assert.deepEqual(
    requests.map((request) => new URL(request.url).host),
    ['runtime-one.test', 'runtime-two.test'],
  );
  assert.equal(new URL(requests[0].url).searchParams.get('path'), path);
  assert.equal(
    new URL(requests[0].url).pathname,
    '/api/workspaces/ws_transport/filesystem/preview',
  );
  assert.ok(requests[0].headers.has('X-Cairnly-Client-Version'));
});

test('disconnected workspaces never fall back to native files', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected transport');
  });
  const provider = new RuntimeFileSystemProvider(
    process.cwd(),
    scope.workspaceId,
    async () => ({ connected: false, runtimeUrl: null }),
    { kind: 'local' },
  );
  await assert.rejects(
    provider.previewFile({ scope, path: 'package.json' }),
    /disconnected/,
  );
  await assert.rejects(
    provider.writeFile({
      scope,
      path: 'package.json',
      content: 'no',
      expectedRevision: 'old',
    }),
    /disconnected/,
  );
  assert.equal(fetch.mock.callCount(), 0);
});

test('binary saves preserve bytes and pass the expected revision', async (t) => {
  const bytes = new Uint8Array([0, 255, 13, 10, 128]);
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    assert.equal(request.method, 'PUT');
    assert.equal(request.headers.get('X-Cairnly-File-Revision'), 'sha256:old');
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()), bytes);
    return json({
      status: 'saved',
      path,
      revision: 'next',
      sizeBytes: bytes.length,
    });
  });
  const provider = new RuntimeFileSystemProvider(
    '/unused',
    scope.workspaceId,
    async () => ({ connected: true, runtimeUrl: 'http://binary.test' }),
    { kind: 'local' },
  );
  assert.equal(
    (
      await provider.writeFile({
        scope,
        path,
        bytes,
        expectedRevision: 'sha256:old',
      })
    ).status,
    'saved',
  );
});

test('media ranges and Runtime range errors retain total file size', async (t) => {
  let invalid = false;
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    assert.equal(request.headers.get('Range'), 'bytes=-3');
    if (invalid)
      return json(
        {
          code: 'range_not_satisfiable',
          message: 'Invalid range',
          details: { size: 10 },
          request_id: 'test',
        },
        416,
      );
    return new Response('789', {
      status: 206,
      headers: {
        'Content-Range': 'bytes 7-9/10',
        'Content-Length': '3',
        'Content-Type': 'video/mp4',
      },
    });
  });
  const provider = new RuntimeFileSystemProvider(
    '/unused',
    scope.workspaceId,
    async () => ({ connected: true, runtimeUrl: 'http://range.test' }),
    { kind: 'local' },
  );
  const result = await provider.openReadStream({ scope, path }, { suffix: 3 });
  assert.equal(result.size, 10);
  assert.equal(result.start, 7);
  assert.equal(result.end, 9);
  assert.equal(result.mime, 'video/mp4');
  const chunks = [];
  for await (const chunk of result.stream) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), '789');
  invalid = true;
  await assert.rejects(
    provider.openReadStream({ scope, path }, { suffix: 3 }),
    (error) => error instanceof FsRangeNotSatisfiableError && error.size === 10,
  );
});

test('stream cancellation aborts transport; missing metadata is rejected', async (t) => {
  let signal: AbortSignal | undefined;
  let missingLength = false;
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    signal = request.signal;
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
        },
      }),
      { headers: missingLength ? {} : { 'Content-Length': '100' } },
    );
  });
  const provider = new RuntimeFileSystemProvider(
    '/unused',
    scope.workspaceId,
    async () => ({ connected: true, runtimeUrl: 'http://stream.test' }),
    { kind: 'local' },
  );
  const result = await provider.openReadStream({ scope, path });
  await new Promise<void>((resolve) => {
    result.stream.once('close', resolve);
    result.stream.destroy();
  });
  assert.equal(signal?.aborted, true);
  missingLength = true;
  await assert.rejects(
    provider.openReadStream({ scope, path }),
    /invalid file metadata/,
  );
});
