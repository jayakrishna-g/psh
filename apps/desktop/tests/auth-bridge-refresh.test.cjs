const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

// A cookie jar per Electron session partition, recording every call.
const partitions = new Map();
function cookieJar(partition) {
  if (!partitions.has(partition)) {
    const jar = { cookies: [], gets: [], sets: [] };
    jar.api = {
      get: async (filter) => {
        jar.gets.push(filter);
        return jar.cookies.filter((cookie) => cookie.url === filter.url && cookie.name === filter.name);
      },
      set: async (cookie) => {
        jar.sets.push(cookie);
        jar.cookies = jar.cookies.filter((existing) => existing.url !== cookie.url || existing.name !== cookie.name);
        jar.cookies.push(cookie);
      },
    };
    partitions.set(partition, jar);
  }
  return partitions.get(partition);
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return {
      ipcMain: { handle: () => {} },
      session: { fromPartition: (partition) => ({ cookies: cookieJar(partition).api }) },
    };
  }
  if (request === 'electron-log/main.js') {
    return { info: () => {}, warn: () => {}, error: () => {} };
  }
  return originalLoad.call(this, request, parent, isMain);
};

require('tsx/cjs');

const { refreshWebClientAuthCookie } = require('../src/main/ipc/auth-bridge.ts');
const { AUTH_COOKIE_NAME, WEBCLIENT_SESSION_PARTITION } = require('../src/main/ipc/auth-bridge-cookie.ts');
Module._load = originalLoad;

const WEB_CLIENT_URL = 'https://chat.example.test/app/chat/new?embed=desktop';
const ORIGIN = 'https://chat.example.test';

function fakeOrchestrator({ webClientUrl = WEB_CLIENT_URL, token = 'access-token-2', cloudConnected = true } = {}) {
  return {
    isCloudConnected: () => cloudConnected,
    getWebClientUrl: () => webClientUrl,
    getSessionToken: async () => token,
  };
}

function webClientJar() {
  partitions.clear();
  return cookieJar(WEBCLIENT_SESSION_PARTITION);
}

test('a signed-in web-client cookie is replaced with the refreshed access token', async () => {
  const jar = webClientJar();
  jar.cookies.push({ url: ORIGIN, name: AUTH_COOKIE_NAME, value: 'access-token-1' });

  await refreshWebClientAuthCookie(fakeOrchestrator());

  assert.equal(jar.sets.length, 1);
  const [cookie] = jar.sets;
  assert.equal(cookie.url, ORIGIN);
  assert.equal(cookie.name, AUTH_COOKIE_NAME);
  assert.equal(cookie.value, 'access-token-2');
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.secure, true);
  assert.deepEqual(jar.cookies.map((entry) => entry.value), ['access-token-2']);
});

test('a web-client that was never signed in is not given a cookie', async () => {
  const jar = webClientJar();

  await refreshWebClientAuthCookie(fakeOrchestrator());

  assert.deepEqual(jar.gets, [{ url: ORIGIN, name: AUTH_COOKIE_NAME }]);
  assert.deepEqual(jar.sets, []);
});

test('nothing is touched without a web-client URL', async () => {
  partitions.clear();

  await refreshWebClientAuthCookie(fakeOrchestrator({ webClientUrl: null }));
  await refreshWebClientAuthCookie(fakeOrchestrator({ webClientUrl: 'file:///tmp/chat.html' }));

  assert.equal(partitions.size, 0);
});

test('a signed-out runtime leaves the existing cookie alone', async () => {
  const jar = webClientJar();
  jar.cookies.push({ url: ORIGIN, name: AUTH_COOKIE_NAME, value: 'access-token-1' });

  await refreshWebClientAuthCookie(fakeOrchestrator({ token: null }));

  assert.deepEqual(jar.sets, []);
  assert.deepEqual(jar.cookies.map((entry) => entry.value), ['access-token-1']);
});

test('the web-client cookie is left alone while Cairnly Cloud is not connected', async () => {
  const jar = webClientJar();
  jar.cookies.push({ url: ORIGIN, name: AUTH_COOKIE_NAME, value: 'access-token-1' });

  await refreshWebClientAuthCookie(fakeOrchestrator({ cloudConnected: false }));

  assert.equal(jar.sets.length, 0);
});
