import assert from 'node:assert/strict';
import test from 'node:test';
import type { OnBeforeSendHeadersListenerDetails, WebContents, WebFrameMain } from 'electron';
import { configureRuntimeAuthToken } from 'cairnly-runtime-bindings/node';
import { authorizeRuntimeAttachmentRequest } from '../src/main/app/runtime-attachment-requests.ts';

const runtimeUrl = 'http://127.0.0.1:54329';
const rendererUrl = 'file:///app/out/renderer/index.html';
const contentPath = '/api/workspaces/ws_abcdef123456/scratchpad/chats/chat_12345678/items/ref_abcdefgh/content';
const mainFrame = {} as WebFrameMain;
const renderer = {
  id: 7, mainFrame, isDestroyed: () => false, getURL: () => rendererUrl,
} as WebContents;
const request = {
  url: runtimeUrl + contentPath, method: 'GET', webContentsId: 7,
  frame: mainFrame, resourceType: 'media', requestHeaders: { Range: 'bytes=2-4' },
} as OnBeforeSendHeadersListenerDetails;
const resolveRuntime = async (workspaceId: string) => {
  assert.equal(workspaceId, 'ws_abcdef123456');
  return { runtimeUrl, connected: true };
};

test('native media requests retain ranges and use only the bound runtime token', async () => {
  configureRuntimeAuthToken('ssh-token', runtimeUrl);
  configureRuntimeAuthToken('unrelated-token', 'http://127.0.0.1:54321');
  try {
    for (const method of ['GET', 'HEAD']) {
      const result = await authorizeRuntimeAttachmentRequest({ ...request, method }, renderer, resolveRuntime, rendererUrl);
      assert.equal(result.cancel, undefined);
      assert.equal(result.requestHeaders?.Authorization, 'Bearer ssh-token');
      assert.equal(result.requestHeaders?.Range, 'bytes=2-4');
      assert.ok(result.requestHeaders?.['X-Cairnly-Client-Version']);
    }
  } finally {
    configureRuntimeAuthToken(null, runtimeUrl);
    configureRuntimeAuthToken(null, 'http://127.0.0.1:54321');
  }
});

test('Chromium content preflights reach the bound runtime without acquiring credentials', async () => {
  configureRuntimeAuthToken('runtime-test-token', runtimeUrl);
  try {
    const preflight = {
      ...request,
      method: 'OPTIONS',
      resourceType: 'xhr' as const,
      requestHeaders: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization,x-cairnly-client-name,x-cairnly-client-version',
      },
    };
    assert.deepEqual(await authorizeRuntimeAttachmentRequest(
      preflight, renderer, resolveRuntime, rendererUrl,
    ), {});
    assert.deepEqual(await authorizeRuntimeAttachmentRequest(
      { ...preflight, frame: { parent: mainFrame } as WebFrameMain },
      renderer, resolveRuntime, rendererUrl,
    ), { cancel: true });
    assert.deepEqual(await authorizeRuntimeAttachmentRequest(
      preflight, renderer, async () => ({ runtimeUrl, connected: false }), rendererUrl,
    ), { cancel: true });
  } finally {
    configureRuntimeAuthToken(null, runtimeUrl);
  }
});

test('native iframe navigations are authenticated but requests inside attachments are denied', async () => {
  const frame = { parent: mainFrame } as WebFrameMain;
  const navigation = await authorizeRuntimeAttachmentRequest(
    { ...request, resourceType: 'subFrame', frame }, renderer, resolveRuntime, rendererUrl,
  );
  assert.ok(navigation.requestHeaders);
  const embeddedRequest = await authorizeRuntimeAttachmentRequest(
    { ...request, resourceType: 'xhr', frame }, renderer, resolveRuntime, rendererUrl,
  );
  assert.deepEqual(embeddedRequest, { cancel: true });
});

test('untrusted windows, missing frames, and navigated app windows never acquire runtime credentials', async () => {
  for (const change of [{ webContentsId: 8 }, { frame: null }, { method: 'POST' }]) {
    assert.deepEqual(await authorizeRuntimeAttachmentRequest(
      { ...request, ...change }, renderer, resolveRuntime, rendererUrl,
    ), { cancel: true });
  }
  assert.deepEqual(await authorizeRuntimeAttachmentRequest(
    request, { ...renderer, getURL: () => 'https://example.com' } as WebContents, resolveRuntime, rendererUrl,
  ), { cancel: true });
});

test('SSH disconnects, endpoint changes, and forged origins fail closed without local fallback', async () => {
  for (const endpoint of [
    { runtimeUrl: null, connected: false },
    { runtimeUrl, connected: false },
    { runtimeUrl: 'http://127.0.0.1:54330', connected: true },
  ]) {
    assert.deepEqual(await authorizeRuntimeAttachmentRequest(
      request, renderer, async () => endpoint, rendererUrl,
    ), { cancel: true });
  }
  assert.deepEqual(await authorizeRuntimeAttachmentRequest(
    { ...request, url: 'http://example.com' + contentPath }, renderer, resolveRuntime, rendererUrl,
  ), { cancel: true });
});

test('unrelated APIs and requests retain their own authentication behavior', async () => {
  assert.deepEqual(await authorizeRuntimeAttachmentRequest(
    { ...request, url: runtimeUrl + '/api/auth/whoami' }, null,
    async () => { throw new Error('must not resolve'); }, rendererUrl,
  ), {});
});
