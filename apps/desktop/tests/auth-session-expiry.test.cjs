const assert = require('node:assert/strict');
const test = require('node:test');

require('tsx/cjs');

const {
  isSessionInvalidatingUnauthorized,
} = require('../src/renderer/src/lib/auth-session-logout.ts');

test('typed Zod session expiry is distinct from feature-scoped upstream 401', () => {
  const requestUrl = 'http://127.0.0.1:7000/api/store/llms';

  assert.equal(isSessionInvalidatingUnauthorized({
    status: 401,
    code: 'session_expired',
    message: 'The Zod session expired.',
  }, requestUrl), true);
  assert.equal(isSessionInvalidatingUnauthorized({
    status: 401,
    code: 'upstream_unauthorized',
    message: 'GitLab token expired.',
  }, requestUrl), false);
});
