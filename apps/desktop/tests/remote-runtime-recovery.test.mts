import assert from 'node:assert/strict';
import test from 'node:test';

import { findHostIdForRuntime } from '../src/renderer/src/lib/remote-runtime-recovery.ts';

test('remote runtime recovery maps request paths to the owning host origin', () => {
  const endpoints = new Map([
    ['host-a', { runtimeUrl: 'http://127.0.0.1:61001' }],
    ['host-b', { runtimeUrl: 'http://127.0.0.1:61002/' }],
  ]);

  assert.equal(
    findHostIdForRuntime('http://127.0.0.1:61002/api/auth/whoami', endpoints),
    'host-b',
  );
  assert.equal(
    findHostIdForRuntime('http://127.0.0.1:61001/socket.io/?transport=websocket', endpoints),
    'host-a',
  );
});

test('remote runtime recovery ignores local, stale, and malformed endpoints', () => {
  const endpoints = new Map([
    ['host-a', { runtimeUrl: 'http://127.0.0.1:61001' }],
    ['host-idle', { runtimeUrl: null }],
  ]);

  assert.equal(findHostIdForRuntime('http://127.0.0.1:50999/api/chats', endpoints), null);
  assert.equal(findHostIdForRuntime('not a URL', endpoints), null);
});
