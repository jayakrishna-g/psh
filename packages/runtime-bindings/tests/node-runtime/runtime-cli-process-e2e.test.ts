import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { runtimeAuthHeaders, runtimeAuthTokenForUrl } from '../../src/core/runtime-auth.js';
import { createLocalRuntimeCliAdapter } from '../../src/node-runtime/runtime-cli.js';
import { RuntimeManager } from '../../src/runtime-api/runtime-manager.js';
import { RuntimeReadyError } from '../../src/runtime-api/runtime.js';
import { waitForChildClose } from '../helpers/child-close.js';
import { budget } from '../helpers/deadlines.js';

const stackRoot = resolve(import.meta.dirname, '../../../..');
const runtimeRoot = join(stackRoot, 'apps', 'runtime');
const runtimePython = join(runtimeRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

// Opt in because this crosses the actual Node -> uv -> Python CLI -> ASGI
// process boundary and requires the sibling Runtime virtualenv and loopback.
for (const reload of [false, true]) {
  test(`real CLI adapter preserves ownership, auth and data across lifecycle changes (reload=${reload})`, {
    skip: process.env.CAIRNLY_RUN_RUNTIME_CLI_E2E !== '1',
    // Multiple cold starts and restarts on Windows are correctness checks.
    timeout: budget(process.platform === 'win32' ? 300_000 : 180_000),
  }, async (t) => {
    assert.ok(existsSync(runtimePython), 'Install the sibling Runtime test virtualenv first');
    const root = mkdtempSync(join(tmpdir(), 'cairnly-cli-adapter-e2e-'));
    const scope = 'adapter-e2e-user';
    const previous = Object.fromEntries(['CAIRNLY_VARIANT', 'CAIRNLY_VARIANT_FILE', 'CAIRNLY_RUNTIME_NO_RELOAD'].map(key => [key, process.env[key]]));
    process.env.CAIRNLY_VARIANT = 'dev';
    delete process.env.CAIRNLY_VARIANT_FILE;
    process.env.CAIRNLY_RUNTIME_NO_RELOAD = reload ? '0' : '1';
    const env: NodeJS.ProcessEnv = {
      CAIRNLY_HOME: join(root, 'data'),
      CAIRNLY_DATA_DIR: join(root, 'data'),
      DB_PATH: join(root, 'data', scope, 'cairnly.db'),
      AUTH_PATH: join(root, 'data', scope, 'auth.json'),
      CAIRNLY_RUNTIME_HOME: join(root, 'runtime'),
      CAIRNLY_LOG_DIR: join(root, 'app-logs'),
      CAIRNLY_RUNTIME_LOG_DIR: join(root, 'logs'),
      CAIRNLY_VARIANT: 'dev',
      CAIRNLY_VARIANT_FILE: join(stackRoot, 'variant.dev.json'),
      DEV_MODE: 'true',
      ENVIRONMENT: 'development',
      LOAD_INFRA_ENV: '0',
      PYTHONPATH: `${runtimeRoot}${process.platform === 'win32' ? ';' : ':'}${join(stackRoot, 'packages', 'cairnly-sdk')}`,
      UV_PROJECT_ENVIRONMENT: join(runtimeRoot, '.venv'),
      UV_NO_SYNC: '1',
      UV_OFFLINE: '1',
      UV_CACHE_DIR: join(root, 'uv-cache'),
    };
    for (const name of ['API_GATEWAY_URL', 'REGISTRY_URL', 'SUPABASE_URL', 'WEB_CLIENT_BFF_URL', 'INTERNET_PROBE_URL']) {
      env[name] = 'http://127.0.0.1:1';
      env[`RUNTIME_${name}`] = 'http://127.0.0.1:1';
    }
    env.SUPABASE_ANON_KEY = env.RUNTIME_SUPABASE_ANON_KEY = 'process-e2e-anon-key';
    const monitors: ChildProcessWithoutNullStreams[] = [];
    const closedMonitors = new Set<ChildProcessWithoutNullStreams>();
    const adapter = (name: string, userId = scope) => createLocalRuntimeCliAdapter({
      devSourceRun: true,
      repoRuntimeDir: runtimeRoot,
      scopeUserId: userId,
      expectedRuntimeVariant: 'dev',
      runtimeBinaryEnv: {
        ...env,
        CAIRNLY_RUNTIME_CLIENT_UID: `adapter-e2e-${name}`,
        CAIRNLY_RUNTIME_CLIENT_UID_HASH: `adapter-e2e-${name}`,
        CAIRNLY_RUNTIME_CLIENT_ID: 'desktop-e2e',
        CAIRNLY_RUNTIME_INSTANCE_ID: `adapter-e2e-${name}`,
        CAIRNLY_RUNTIME_INSTANCE_DIR: join(root, 'instances', name),
        CAIRNLY_RUNTIME_LOG_ID: `adapter-e2e-${name}`,
      },
    }, { onStatusMonitorSpawn: child => {
      monitors.push(child);
      child.once('close', () => closedMonitors.add(child));
    } });
    const owner = adapter('owner');
    const sameInstance = adapter('owner');
    const peer = adapter('peer');
    const conflictingScope = adapter('wrong-scope', 'another-user');
    const manager = new RuntimeManager(owner);
    let completed = false;
    t.after(async () => {
      try {
        await owner.stop();
        assert.equal((await owner.status()).running, false);
      } finally {
        const closing = monitors.filter(child => !closedMonitors.has(child)).map(waitForChildClose);
        owner.closeStatusMonitor?.();
        sameInstance.closeStatusMonitor?.();
        peer.closeStatusMonitor?.();
        conflictingScope.closeStatusMonitor?.();
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await Promise.all(closing);
      }
      if (completed) rmSync(root, { recursive: true, force: true });
    });
    t.diagnostic(`Isolated process data: ${root}`);

    const [initialUrl, reusedUrl] = await Promise.all([manager.ensureReady(), sameInstance.ensureReady()]);
    assert.equal(initialUrl, reusedUrl);
    const initial = await owner.status();
    assert.equal(initial.ready, true);
    assert.ok(initial.pid && initial.storageOwnerId && initial.authToken);
    assert.equal(sameInstance.authToken(), initial.authToken);
    assert.equal(runtimeAuthTokenForUrl(initialUrl), initial.authToken);

    // Repeated and concurrent observations share one interpreter, but always
    // read live ownership/health. Killing that monitor must not restart Runtime.
    assert.equal(monitors.length, 1);
    const polls = await Promise.all([owner.status(), owner.status(), owner.status()]);
    assert.ok(polls.every(status => status.pid === initial.pid));
    assert.equal((await owner.status()).pid, initial.pid);
    assert.equal(monitors.length, 1);
    const monitorClosed = waitForChildClose(monitors[0]!);
    monitors[0]!.kill('SIGKILL');
    await monitorClosed;
    await assert.rejects(owner.status(), /backoff/);
    await delay(1_050);
    assert.equal((await owner.status()).pid, initial.pid);
    assert.equal(monitors.length, 2);
    assert.equal(await manager.ensureReady(), initialUrl);
    assert.equal((await owner.status()).authToken, initial.authToken);

    async function api(url: string, path: string, method = 'GET', body?: unknown) {
      const response = await fetch(url + path, {
        method,
        headers: { ...runtimeAuthHeaders(url), 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, 200, `${method} ${path}: ${await response.clone().text()}`);
      return await response.json();
    }
    assert.equal((await fetch(initialUrl + '/api/workspaces')).status, 401);
    const workspaceRoot = join(root, 'project');
    mkdirSync(workspaceRoot);
    const workspace = await api(initialUrl, '/api/workspaces', 'POST', { workspace_root: workspaceRoot });
    const chatsPath = `/api/workspaces/${workspace.workspace_id}/chats`;
    const chat = await api(initialUrl, chatsPath, 'POST', { title: 'Lifecycle persistence' });
    const transcript = join(root, 'data', scope, 'workspaces', workspace.workspace_id, 'chats', chat.chat_id, 'segment-000.jsonl');
    assert.ok(existsSync(transcript));
    const originalTranscript = readFileSync(transcript, 'utf8');

    const ownershipConflict = (error: unknown) => error instanceof RuntimeReadyError && error.code === 'runtime_storage_owned';
    t.diagnostic('Checking data-directory reuse and overlapping-scope refusal');
    // Complete descriptors belong to the data directory, not the client path.
    // A second authorized client reuses the same owner; an overlapping store
    // with a different user scope must never acquire or stop it.
    assert.equal(await peer.ensureReady(), initialUrl);
    assert.equal((await peer.status()).pid, initial.pid);
    assert.equal(peer.authToken(), initial.authToken);
    rmSync(join(root, 'instances', 'owner', 'runtime.lock'), { force: true });
    assert.equal(await peer.ensureReady(), initialUrl, 'data owner must survive a lost versioned launch record');
    assert.equal((await peer.status()).pid, initial.pid);
    await assert.rejects(conflictingScope.ensureReady(), ownershipConflict);
    await assert.rejects(conflictingScope.restart(), ownershipConflict);
    await assert.rejects(conflictingScope.stop(), ownershipConflict);
    assert.equal((await conflictingScope.status()).ready, false);
    assert.equal((await owner.status()).pid, initial.pid);

    // Explicit restart rotates both owner identity and transport credentials.
    t.diagnostic('Checking restart, credential rotation and persisted chat');
    const restartedUrl = await manager.restart();
    const restarted = await owner.status();
    assert.notEqual(restarted.pid, initial.pid);
    assert.notEqual(restarted.storageOwnerId, initial.storageOwnerId);
    assert.notEqual(restarted.authToken, initial.authToken);
    assert.equal(runtimeAuthTokenForUrl(restartedUrl), restarted.authToken);
    assert.equal((await fetch(restartedUrl + '/api/workspaces', { headers: { Authorization: `Bearer ${initial.authToken}` } })).status, 401);
    assert.equal((await api(restartedUrl, chatsPath))[0].chat_id, chat.chat_id);
    assert.equal(readFileSync(transcript, 'utf8'), originalTranscript);

    if (!reload) {
      // The PID is obtained from our isolated ready endpoint, and the health
      // identity is checked immediately before killing this test-owned daemon.
      const health = await api(restartedUrl, '/health');
      assert.equal(health.pid, restarted.pid);
      assert.equal(health.storage_owner_id, restarted.storageOwnerId);
      process.kill(restarted.pid!, 'SIGKILL');
      // Discovery can still observe the dying process's storage descriptor;
      // readiness must already be false rather than replaying the last frame.
      assert.equal((await owner.status()).ready, false, 'monitor must not replay its cached ready state');
      const recoveredUrl = await manager.ensureReady();
      const recovered = await owner.status();
      assert.notEqual(recovered.pid, restarted.pid);
      assert.equal((await api(recoveredUrl, chatsPath))[0].chat_id, chat.chat_id);
      assert.equal(readFileSync(transcript, 'utf8'), originalTranscript);
    }

    // Another client with the same identity may restart the daemon. Monitoring
    // reports its new token without publishing half a connection to the host.
    const previousToken = owner.authToken();
    const rotatedUrl = await sameInstance.restart();
    const observedRotation = await owner.status();
    assert.notEqual(observedRotation.authToken, previousToken);
    assert.equal(owner.authToken(), previousToken);
    assert.equal(await manager.ensureReady(), rotatedUrl);
    assert.equal(runtimeAuthTokenForUrl(rotatedUrl), observedRotation.authToken);
    assert.equal((await api(rotatedUrl, chatsPath))[0].chat_id, chat.chat_id);
    assert.equal(readFileSync(transcript, 'utf8'), originalTranscript);

    // Stop is an ordering barrier even when the next ensure is requested before
    // it completes. Independent ensure calls must then see that same owner.
    const stopping = owner.stop();
    const afterStop = manager.ensureReady();
    await stopping;
    const finalUrl = await afterStop;
    assert.equal(await sameInstance.ensureReady(), finalUrl);
    assert.equal((await api(finalUrl, chatsPath))[0].chat_id, chat.chat_id);
    await api(finalUrl, `${chatsPath}/${chat.chat_id}`, 'DELETE');
    assert.deepEqual(await api(finalUrl, chatsPath), []);
    await owner.stop();
    await owner.stop();
    assert.equal((await owner.status()).running, false);
    completed = true;
  });
}
