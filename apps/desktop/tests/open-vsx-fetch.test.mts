import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  fetchOpenVsx,
  isAllowedOpenVsxUrl,
  OPEN_VSX_MAX_BYTES,
  type OpenVsxRequestFactory,
} from '../src/main/services/open-vsx-fetch.ts';

/** A ClientRequest that plays back a script once `end()` is called. */
function fakeRequests(script: (request: FakeRequest) => void) {
  const made: FakeRequest[] = [];
  const factory: OpenVsxRequestFactory = (options) => {
    const request = new FakeRequest(options, script);
    made.push(request);
    return request;
  };
  return { factory, made };
}

class FakeRequest extends EventEmitter {
  followed = 0;
  aborted = false;
  constructor(
    readonly options: Parameters<OpenVsxRequestFactory>[0],
    private readonly script: (request: FakeRequest) => void,
  ) {
    super();
  }
  followRedirect() {
    this.followed += 1;
  }
  abort() {
    this.aborted = true;
  }
  end() {
    queueMicrotask(() => this.script(this));
  }
  respond(statusCode: number, headers: Record<string, string>, chunks: Buffer[]) {
    const response = Object.assign(new EventEmitter(), { statusCode, headers });
    this.emit('response', response);
    for (const chunk of chunks) {
      if (this.aborted) return;
      response.emit('data', chunk);
    }
    if (!this.aborted) response.emit('end');
  }
}

test('only open-vsx.org starts a request; only Open VSX hosts are followed', () => {
  assert.equal(isAllowedOpenVsxUrl('https://open-vsx.org/api/-/search?query=x', { redirect: false }), true);
  for (const url of [
    'http://open-vsx.org/api',
    'https://openvsx.eclipsecontent.org/a.vsix',
    'https://evil.example/open-vsx.org',
    'https://user:pass@open-vsx.org/api',
    'https://open-vsx.org:8443/api',
    'not a url',
  ]) {
    assert.equal(isAllowedOpenVsxUrl(url, { redirect: false }), false, url);
  }
  assert.equal(isAllowedOpenVsxUrl('https://openvsx.eclipsecontent.org/a.vsix', { redirect: true }), true);
  assert.equal(isAllowedOpenVsxUrl('https://example.com/a.vsix', { redirect: true }), false);
});

test('refuses a URL off Open VSX before making any request', async () => {
  const { factory, made } = fakeRequests(() => {});
  await assert.rejects(fetchOpenVsx({ url: 'https://example.com/theme.vsix' }, factory), /open-vsx\.org/);
  assert.equal(made.length, 0);
});

test('follows the redirect to Open VSX storage, without session cookies, and returns the body', async () => {
  const { factory, made } = fakeRequests((request) => {
    request.emit('redirect', 302, 'GET', 'https://openvsx.eclipsecontent.org/demo/theme.vsix');
    request.respond(200, { 'content-length': '6' }, [Buffer.from('abc'), Buffer.from('def')]);
  });
  const result = await fetchOpenVsx({ url: 'https://open-vsx.org/api/demo/theme/file/theme.vsix' }, factory);
  assert.equal(made[0]!.followed, 1);
  assert.equal(made[0]!.options.useSessionCookies, false);
  assert.equal(made[0]!.options.credentials, 'omit');
  assert.equal(result.status, 200);
  assert.equal(new TextDecoder().decode(result.body!), 'abcdef');
});

test('aborts a redirect to any other host instead of following it', async () => {
  const { factory, made } = fakeRequests((request) => {
    request.emit('redirect', 302, 'GET', 'https://attacker.example/theme.vsix');
  });
  await assert.rejects(
    fetchOpenVsx({ url: 'https://open-vsx.org/api/demo/theme/file/theme.vsix' }, factory),
    /unexpected host/,
  );
  assert.equal(made[0]!.followed, 0);
  assert.equal(made[0]!.aborted, true);
});

test('HEAD reports the size without a body', async () => {
  const { factory } = fakeRequests((request) => request.respond(200, { 'content-length': '1024' }, []));
  const result = await fetchOpenVsx({ url: 'https://open-vsx.org/api/x.vsix', method: 'HEAD' }, factory);
  assert.deepEqual(result, { status: 200, contentLength: 1024, body: null });
});

test('stops reading a body over the cap and says how large it was', async () => {
  const declared = fakeRequests((request) =>
    request.respond(200, { 'content-length': String(OPEN_VSX_MAX_BYTES + 1) }, [Buffer.alloc(1)]),
  );
  const big = await fetchOpenVsx({ url: 'https://open-vsx.org/api/x.vsix' }, declared.factory);
  assert.equal(big.body, null);
  assert.equal(big.contentLength, OPEN_VSX_MAX_BYTES + 1);
  assert.equal(declared.made[0]!.aborted, true);

  const streamed = fakeRequests((request) =>
    request.respond(200, {}, [Buffer.alloc(OPEN_VSX_MAX_BYTES), Buffer.alloc(1), Buffer.alloc(1)]),
  );
  const undeclared = await fetchOpenVsx({ url: 'https://open-vsx.org/api/x.vsix' }, streamed.factory);
  assert.equal(undeclared.body, null);
  assert.equal(undeclared.contentLength, OPEN_VSX_MAX_BYTES + 1);
});
