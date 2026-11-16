import assert from 'node:assert/strict';
import test from 'node:test';

import { isRequestForRuntime } from '../src/renderer/src/lib/runtime-request-scope.ts';

test('matches runtime requests by origin while allowing route differences', () => {
  assert.equal(
    isRequestForRuntime(
      'http://127.0.0.1:7777/api/workspaces/ws_123',
      'http://127.0.0.1:7777',
    ),
    true,
  );
  assert.equal(
    isRequestForRuntime(
      'http://127.0.0.1:7778/api/workspaces/ws_123',
      'http://127.0.0.1:7777',
    ),
    false,
  );
});

test('rejects missing or malformed runtime endpoints', () => {
  assert.equal(isRequestForRuntime('not a url', 'http://127.0.0.1:7777'), false);
  assert.equal(isRequestForRuntime('http://127.0.0.1:7777/health', null), false);
});
