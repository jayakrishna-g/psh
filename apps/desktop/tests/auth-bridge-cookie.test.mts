import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AUTH_COOKIE_NAME,
  COOKIE_MAX_AGE_SECONDS,
  buildWebClientAuthCookie,
  isSameWebClientOrigin,
  parseWebClientOrigin,
} from '../src/main/ipc/auth-bridge-cookie.ts';

test('web-client auth cookie is scoped to the web-client origin and root path', () => {
  const nowMs = 1_700_000_000_000;
  const cookie = buildWebClientAuthCookie(
    'https://chat.example.com/app/chat/new?embed=desktop',
    'session-token',
    nowMs,
  );

  assert.deepEqual(cookie, {
    url: 'https://chat.example.com',
    name: AUTH_COOKIE_NAME,
    value: 'session-token',
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    expirationDate: Math.floor(nowMs / 1000) + COOKIE_MAX_AGE_SECONDS,
  });
});

test('web-client auth cookie is not secure for local http origins', () => {
  const cookie = buildWebClientAuthCookie('http://127.0.0.1:3000', 'session-token');
  assert.equal(cookie?.url, 'http://127.0.0.1:3000');
  assert.equal(cookie?.secure, false);
});

test('web-client auth cookie rejects non-http origins', () => {
  assert.equal(parseWebClientOrigin('file:///tmp/chat.html'), null);
  assert.equal(buildWebClientAuthCookie('mailto:test@example.com', 'session-token'), null);
});

test('web-client origin check only allows the configured origin', () => {
  assert.equal(
    isSameWebClientOrigin(
      'https://chat.example.com/chat/new?embed=desktop',
      'https://chat.example.com/',
    ),
    true,
  );
  assert.equal(
    isSameWebClientOrigin(
      'https://evil.example.com/chat/new',
      'https://chat.example.com/',
    ),
    false,
  );
  assert.equal(
    isSameWebClientOrigin(
      'http://127.0.0.1:3001/chat/new',
      'http://127.0.0.1:3000',
    ),
    false,
  );
});
