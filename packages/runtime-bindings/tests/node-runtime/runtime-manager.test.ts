import assert from 'node:assert/strict';
import test from 'node:test';

import { RuntimeManager } from '../../src/runtime-api/runtime-manager.js';
import { configureRuntimeAuthToken, runtimeAuthHeaders, runtimeAuthTokenForUrl } from '../../src/core/runtime-auth.js';
import { createLocalRuntimeCliAdapter } from '../../src/node-runtime/runtime-cli.js';
import { RuntimeProbe } from '../../src/runtime-supervision/runtime-probe.js';
import { RuntimeSupervisor } from '../../src/runtime-supervision/runtime-supervisor.js';

test('automatic ensure installs a replacement daemon token before protected metadata requests', async () => {
  let generation = 0;
  const adapter = createLocalRuntimeCliAdapter({ devSourceRun: true }, {
    runSync: (_command, args) => {
      assert.ok(args.includes('ensure'));
      assert.ok(!args.includes('--restart'));
      generation += 1;
      return { status: 0, stderr: '', stdout: JSON.stringify({
        ok: true, running: true, healthy: true, ready: true,
        port: 7300 + generation, token: `token-${generation}`,
      }) };
    },
  });
  const manager = new RuntimeManager(adapter);
  const priorToken = runtimeAuthTokenForUrl();
  try {
    const firstUrl = await manager.ensureReady();
    assert.deepEqual(runtimeAuthHeaders(firstUrl), { Authorization: 'Bearer token-1' });
    const replacementUrl = await manager.ensureReady();
    assert.deepEqual(runtimeAuthHeaders(replacementUrl), { Authorization: 'Bearer token-2' });
    assert.equal(runtimeAuthTokenForUrl(firstUrl), null);
  } finally {
    configureRuntimeAuthToken(null, 'http://127.0.0.1:7301');
    configureRuntimeAuthToken(null, 'http://127.0.0.1:7302');
    configureRuntimeAuthToken(priorToken);
  }
});

for (const samePort of [false, true]) {
  test(`status cannot split main/renderer credentials after external restart (same port: ${samePort})`, async () => {
    let generation = 1;
    const adapter = createLocalRuntimeCliAdapter({ devSourceRun: true }, {
      runSync: () => ({ status: 0, stderr: '', stdout: JSON.stringify({
        ok: true, running: true, healthy: true, ready: true,
        port: samePort ? 7310 : 7310 + generation, token: `review-token-${generation}`,
      }) }),
    });
    const manager = new RuntimeManager(adapter);
    const firstUrl = await manager.ensureReady();
    let ensured = 0;
    const supervisor = new RuntimeSupervisor({
      probe: new RuntimeProbe(adapter), pollIntervalMs: 60_000,
      restartRuntime: async () => assert.fail('a replacement daemon must be adopted, not restarted'),
      ensureRuntime: async () => { ensured += 1; return manager.ensureReady(); },
      emitIssue: () => {},
    });
    try {
      supervisor.start(firstUrl);
      generation = 2;
      await adapter.status();
      assert.equal(adapter.authToken(), runtimeAuthTokenForUrl(firstUrl),
        'status must not publish credentials that main has not installed');
      await supervisor.pollOnce();
      assert.equal(ensured, 1);
      const nextUrl = samePort ? firstUrl : 'http://127.0.0.1:7312';
      assert.equal(runtimeAuthTokenForUrl(nextUrl), 'review-token-2');
      assert.equal(adapter.authToken(), runtimeAuthTokenForUrl(nextUrl));
    } finally {
      supervisor.stop();
      for (const port of [7310, 7311, 7312]) configureRuntimeAuthToken(null, `http://127.0.0.1:${port}`);
      configureRuntimeAuthToken(null);
    }
  });
}
