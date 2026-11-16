import assert from 'node:assert/strict';
import test from 'node:test';

import {
  configureRuntimeClientIdentity,
  runtimeClientIdentity,
} from '../../src/core/client-identity.js';
import {
  configureRuntimeAuthToken,
  runtimeAuthHeaders,
} from '../../src/core/runtime-auth.js';

function bearerToken(headers: Record<string, string>): string | null {
  const authorization = headers.Authorization;
  return authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : null;
}

test('duplicate runtime-bindings module instances share process identity and auth state', async (t) => {
  const originalIdentity = runtimeClientIdentity();
  const originalToken = bearerToken(runtimeAuthHeaders());
  t.after(() => {
    configureRuntimeClientIdentity(originalIdentity);
    configureRuntimeAuthToken(originalToken);
  });

  const moduleUrl = new URL('../../src/core/runtime-context.ts', import.meta.url).href;
  const copyA = await import(`${moduleUrl}?copy=a`);
  const copyB = await import(`${moduleUrl}?copy=b`);

  assert.notEqual(copyA.runtimeProcessContext, copyB.runtimeProcessContext);
  assert.equal(copyA.runtimeProcessContext(), copyB.runtimeProcessContext());

  copyA.runtimeProcessContext().clientIdentity = {
    name: 'mixed-install-desktop',
    version: '26.704.0-test',
    variant: 'dev',
  };
  copyB.runtimeProcessContext().authToken = 'mixed-install-token';

  assert.deepEqual(runtimeClientIdentity(), {
    name: 'mixed-install-desktop',
    version: '26.704.0-test',
    variant: 'dev',
  });
  assert.deepEqual(runtimeAuthHeaders(), {
    Authorization: 'Bearer mixed-install-token',
  });
});
