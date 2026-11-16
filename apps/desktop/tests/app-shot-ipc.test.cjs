const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const test = require('node:test');
const handlers = new Map();
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron')
    return { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) } };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { registerAppShotIpc } = require('../src/main/ipc/app-shot.ts');
Module._load = originalLoad;

const capture = {
  status: 'captured',
  capture: {
    bytes: new Uint8Array([1, 2]),
    fileName: 'window.png',
    width: 120,
    height: 80,
  },
};
function fixture(t, options = {}) {
  handlers.clear();
  const sender = new EventEmitter();
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  const foreign = new EventEmitter();
  foreign.mainFrame = {};
  foreign.isDestroyed = () => false;
  const win = { isDestroyed: () => false, webContents: sender };
  let user = 'user-a';
  const users = new Set();
  const dispose = registerAppShotIpc(
    {
      openPicker: options.openPicker ?? (async () => ({ status: 'sources', sources: [] })),
      captureSource: options.captureSource ?? (async (sourceId) =>
        sourceId === 'window:1' ? capture : { status: 'failed', code: 'source-unavailable' }),
      openScreenRecordingSettings: async () => ({ status: 'opened' }),
    },
    {
      getMainWindow: () => options.pet ? null : win,
      getPetWindow: () => options.pet ? win : null,
      getUserId: () => user,
      onUserChanged: (listener) => {
        users.add(listener);
        return () => users.delete(listener);
      },
    },
  );
  t.after(dispose);
  const invoke = (channel, request, client = sender, frame = client.mainFrame) =>
    handlers.get(channel)?.({ sender: client, senderFrame: frame }, request);
  return {
    sender, foreign, invoke, dispose,
    setUser(next) {
      user = next;
      for (const listener of users) listener();
    },
  };
}

test('only the shared AppShot picker, capture and permission operations are exposed', (t) => {
  fixture(t);
  assert.deepEqual([...handlers.keys()].sort(), [
    'app-shot:capture-source',
    'app-shot:open-picker',
    'app-shot:open-screen-recording-settings',
  ]);
});

for (const pet of [false, true]) {
  test(`shared AppShot serves the authenticated ${pet ? 'Pet' : 'Main'} renderer`, async (t) => {
    const f = fixture(t, { pet });
    assert.deepEqual(await f.invoke('app-shot:open-picker'), { status: 'sources', sources: [] });
    assert.deepEqual(await f.invoke('app-shot:capture-source', { sourceId: 'window:1' }), capture);
    assert.deepEqual(await f.invoke('app-shot:capture-source', { sourceId: {} }),
      { status: 'failed', code: 'source-unavailable' });
    assert.deepEqual(await f.invoke('app-shot:open-screen-recording-settings'), { status: 'opened' });
  });
}

test('shared picker operations reject foreign, subframe and signed-out callers', async (t) => {
  const f = fixture(t);
  for (const channel of ['app-shot:open-picker', 'app-shot:capture-source']) {
    assert.deepEqual(await f.invoke(channel, { sourceId: 'window:1' }, f.foreign), { status: 'cancelled' });
    assert.deepEqual(await f.invoke(channel, { sourceId: 'window:1' }, f.sender, {}), { status: 'cancelled' });
    f.setUser(null);
    assert.deepEqual(await f.invoke(channel, { sourceId: 'window:1' }), { status: 'cancelled' });
    f.setUser('user-a');
  }
  assert.deepEqual(await f.invoke('app-shot:open-screen-recording-settings', undefined, f.foreign),
    { status: 'failed' });
});

test('an account roundtrip discards a late shared-picker result', async (t) => {
  let finish;
  const f = fixture(t, { openPicker: () => new Promise((resolve) => { finish = resolve; }) });
  const pending = f.invoke('app-shot:open-picker');
  f.setUser('user-b');
  f.setUser('user-a');
  finish({ status: 'sources', sources: [] });
  assert.deepEqual(await pending, { status: 'cancelled' });
});

for (const invalidate of ['destroy', 'navigate', 'dispose']) {
  test(`a late shared capture is ignored after renderer ${invalidate}`, async (t) => {
    let finish;
    const f = fixture(t, { captureSource: () => new Promise((resolve) => { finish = resolve; }) });
    const pending = f.invoke('app-shot:capture-source', { sourceId: 'window:1' });
    if (invalidate === 'destroy') f.sender.isDestroyed = () => true;
    else if (invalidate === 'navigate') f.sender.mainFrame = {};
    else f.dispose();
    finish(capture);
    assert.deepEqual(await pending, { status: 'cancelled' });
  });
}
