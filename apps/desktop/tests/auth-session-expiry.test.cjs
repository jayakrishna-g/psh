const assert = require('node:assert/strict');
const test = require('node:test');

require('tsx/cjs');

const {
  isSessionInvalidatingUnauthorized,
  shouldTriggerSessionLogout,
} = require('../src/renderer/src/lib/auth-session-logout.ts');

test('typed Cairnly session expiry is distinct from feature-scoped upstream 401', () => {
  const requestUrl = 'http://127.0.0.1:7000/api/store/llms';

  assert.equal(isSessionInvalidatingUnauthorized({
    status: 401,
    code: 'session_expired',
    message: 'The Cairnly session expired.',
  }, requestUrl), true);
  assert.equal(isSessionInvalidatingUnauthorized({
    status: 401,
    code: 'upstream_unauthorized',
    message: 'GitLab token expired.',
  }, requestUrl), false);
});

test('a runtime 401 re-checks only a connected Cairnly Cloud account', () => {
  const idle = { status: 'idle', message: null };
  // Signed out of the cloud is a normal state: nothing to disconnect, and the
  // local user is never signed out by a 401.
  assert.equal(shouldTriggerSessionLogout(idle, false, 'authenticated'), false);
  assert.equal(shouldTriggerSessionLogout(idle, true, 'authenticated'), true);
  assert.equal(shouldTriggerSessionLogout(idle, true, 'runtime_ready'), true);
  assert.equal(shouldTriggerSessionLogout(idle, true, 'runtime_starting'), false);
  assert.equal(shouldTriggerSessionLogout({ status: 'waiting', message: null }, true, 'authenticated'), false);
});
