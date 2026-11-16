const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const listeners = new Map();
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'electron') return { ipcMain: { on: (name, listener) => listeners.set(name, listener) } };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { registerTrayIpc } = require('../src/main/ipc/tray.ts');
Module._load = originalLoad;

function fixture() {
  const received = [];
  const main = { mainFrame: {}, isDestroyed: () => false };
  const pet = { mainFrame: {}, isDestroyed: () => false };
  let userId = 'user-a';
  let userChanged;
  registerTrayIpc((rows) => received.push(rows), {
    getUserId: () => userId, getMainWindow: () => ({ webContents: main }), getPetWindow: () => ({ webContents: pet }),
    onUserChanged: (listener) => { userChanged = listener; return () => {}; },
  });
  return { received, main, pet, setUser: (id) => { userId = id; userChanged?.(); },
    publish: (payload, sender = pet, senderFrame = sender.mainFrame) =>
      listeners.get('tray:unread-chats-update')({ sender, senderFrame }, payload),
  };
}
const chat = { workspaceId: 'pet', chatId: 'done', title: 'Answer from Pet' };

test('only current-account top-level Desktop/Pet windows can publish persisted unread cursors', () => {
  const f = fixture();
  const request = { userId: 'user-a', revision: 1, chats: [chat] };
  f.publish(request, { mainFrame: {}, isDestroyed: () => false });
  f.publish(request, f.pet, {});
  f.publish({ ...request, userId: 'user-b' });
  f.publish({ chats: [chat] });
  assert.deepEqual(f.received, []);
  f.publish(request);
  assert.deepEqual(f.received, [[chat]]);
  f.setUser(null);
  f.publish({ ...request, revision: 2 });
  assert.equal(f.received.length, 1);
});

test('an older or duplicate renderer projection cannot revive a read badge', () => {
  const f = fixture();
  f.publish({ userId: 'user-a', revision: 2, chats: [] }, f.main);
  f.publish({ userId: 'user-a', revision: 1, chats: [chat] });
  f.publish({ userId: 'user-a', revision: 2, chats: [chat] });
  assert.deepEqual(f.received, [[]]);
  f.setUser('user-b');
  f.publish({ userId: 'user-b', revision: 1, chats: [] });
  assert.deepEqual(f.received, [[], []]);
});

test('invalid rows do not clear unread tasks or advance the accepted revision', () => {
  const f = fixture();
  f.publish({ userId: 'user-a', revision: 1, chats: [chat] });
  for (const row of [null, {}, { ...chat, workspaceId: 3 }, { ...chat, title: {} }]) {
    f.publish({ userId: 'user-a', revision: 3, chats: [row] });
  }
  assert.deepEqual(f.received, [[chat]]);
  f.publish({ userId: 'user-a', revision: 2, chats: [] });
  assert.deepEqual(f.received, [[chat], []]);
});

test('a quick account roundtrip accepts restored cursors even without an intervening publication', () => {
  const f = fixture();
  f.publish({ userId: 'user-a', revision: 4, chats: [chat] });
  f.setUser('user-b');
  f.setUser('user-a');
  f.publish({ userId: 'user-a', revision: 4, chats: [chat] });
  assert.deepEqual(f.received, [[chat], [chat]]);
});
