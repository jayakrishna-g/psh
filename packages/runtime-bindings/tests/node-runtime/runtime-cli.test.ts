import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  createLocalRuntimeCliAdapter,
  createAttachedRuntimeCliAdapter,
  type RuntimeCliInvokeResult,
  parseRuntimeStatusJson,
  resolveLocalRuntimeCliCommand,
  serializeRuntimeStatusJson,
} from '../../src/node-runtime/runtime-cli.js';
import { RuntimeReadyError } from '../../src/runtime-api/runtime.js';
import { runtimeMinimalConstraintsFile } from '../../src/node-runtime/lifecycle/runtime-constraints.js';
import { RUNTIME_BINARY_ENV_VAR, packagedRuntimeBinaryPath } from '../../src/node-runtime/runtime-binary.js';
import { variant } from '../../src/node-runtime/variant.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('resolveLocalRuntimeCliCommand uses the packaged runtime command by default', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-cli-empty-package-'));
  try {
    const command = resolveLocalRuntimeCliCommand({
      runtimeBinaryPackageRoot: root,
      runtimeBinaryResourceRoot: null,
      runtimeBinaryEnv: {},
    });

    assert.deepEqual(command, {
      mode: 'packaged',
      command: variant.runtimeCommand,
      argsPrefix: [],
      cwd: undefined,
      scopeUserId: undefined,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveLocalRuntimeCliCommand uses a package-local runtime binary when it exists', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-cli-package-bin-'));
  try {
    const binaryPath = packagedRuntimeBinaryPath({
      packageRoot: root,
      command: variant.runtimeCommand,
    });
    mkdirSync(dirname(binaryPath), { recursive: true });
    writeFileSync(binaryPath, '');

    const command = resolveLocalRuntimeCliCommand({
      runtimeBinaryPackageRoot: root,
      runtimeBinaryEnv: {},
    });

    assert.deepEqual(command, {
      mode: 'packaged',
      command: binaryPath,
      argsPrefix: [],
      cwd: undefined,
      scopeUserId: undefined,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveLocalRuntimeCliCommand honors the runtime binary env override', () => {
  const command = resolveLocalRuntimeCliCommand({
    runtimeBinaryEnv: { [RUNTIME_BINARY_ENV_VAR]: '/opt/cairnly/runtime' },
  });

  assert.deepEqual(command, {
    mode: 'packaged',
    command: '/opt/cairnly/runtime',
    argsPrefix: [],
    cwd: undefined,
    scopeUserId: undefined,
  });
});

test('resolveLocalRuntimeCliCommand uses uv source mode when repoRuntimeDir is configured', () => {
  const command = resolveLocalRuntimeCliCommand({
    devSourceRun: true,
    repoRuntimeDir: '/tmp/local-runtime',
    scopeUserId: 'scoped-user',
  });

  assert.deepEqual(command, {
    mode: 'dev-source',
    command: 'uv',
    argsPrefix: ['run', 'python', '-m', 'local_runtime'],
    cwd: '/tmp/local-runtime',
    scopeUserId: 'scoped-user',
  });
});

test('parseRuntimeStatusJson normalizes runtime CLI status output', () => {
  const status = parseRuntimeStatusJson(
    JSON.stringify({
      running: true,
      healthy: true,
      pid: 4242,
      port: 6110,
      lock_path: '/tmp/runtime.lock',
      version: '0.4.0',
      token: 'secret-token',
    }),
  );

  assert.deepEqual(status, {
    running: true,
    healthy: true,
    pid: 4242,
    port: 6110,
    lockPath: '/tmp/runtime.lock',
    version: '0.4.0',
    variant: null,
    authToken: 'secret-token',
  });
});

test('serializeRuntimeStatusJson restores the runtime CLI payload shape', () => {
  assert.deepEqual(
    serializeRuntimeStatusJson({
      running: true,
      healthy: true,
      pid: 4242,
      port: 6110,
      lockPath: '/tmp/runtime.lock',
      version: '0.4.0',
      authToken: null,
    }),
    {
      running: true,
      healthy: true,
      pid: 4242,
      port: 6110,
      lock_path: '/tmp/runtime.lock',
      version: '0.4.0',
    },
  );
});

test('createLocalRuntimeCliAdapter invoke delegates to the resolved runtime command', async () => {
  const seen: Array<{
    command: string;
    args: string[];
    timeoutMs?: number;
    env: NodeJS.ProcessEnv;
  }> = [];
  const adapter = createLocalRuntimeCliAdapter(
    {
      devSourceRun: true,
      repoRuntimeDir: '/tmp/local-runtime',
      runtimeBinaryEnv: {
        CAIRNLY_RUNTIME_VERSION: '1.2.3',
        CAIRNLY_RUNTIME_INSTANCE: 'desktop',
      },
    },
    {
      runSync: (command, args, options) => {
        seen.push({ command, args, timeoutMs: options.timeoutMs, env: options.env });
        return {
          status: 0,
          stdout: 'ok\n',
          stderr: '',
        };
      },
    },
  );

  const result = await adapter.invoke(['status'], { timeoutMs: 2_500 });

  assert.deepEqual(result, {
    status: 0,
    stdout: 'ok\n',
    stderr: '',
  });
  assert.deepEqual(seen, [
    {
      command: 'uv',
      args: ['run', 'python', '-m', 'local_runtime', 'status'],
      timeoutMs: 2_500,
      env: seen[0].env,
    },
  ]);
  assert.equal(seen[0].env.PYTHONUNBUFFERED, '1');
  assert.equal(seen[0].env.OBJC_DISABLE_INITIALIZE_FORK_SAFETY, 'YES');
  assert.equal(seen[0].env.CAIRNLY_RUNTIME_VERSION, '1.2.3');
  assert.equal(seen[0].env.CAIRNLY_RUNTIME_INSTANCE, 'desktop');
});

test('createLocalRuntimeCliAdapter invoke does not block on long-running packaged commands', async () => {
  const adapter = createLocalRuntimeCliAdapter({
    runtimeBinaryEnv: {
      [RUNTIME_BINARY_ENV_VAR]: process.execPath,
    },
  });

  const startedAt = Date.now();
  const resultPromise = adapter.invoke([
    '-e',
    'setTimeout(() => { console.log("ok"); }, 250)',
  ], { timeoutMs: 2_000 });
  const returnedAfterMs = Date.now() - startedAt;

  assert.ok(
    returnedAfterMs < 100,
    `invoke should return before the child exits, returned after ${returnedAfterMs}ms`,
  );

  const result = await resultPromise;
  assert.equal(result.status, 0);
  assert.match(result.stdout, /ok/);
});

test('source runtime launch defaults to dev variant mesh settings', async () => {
  const previous = {
    CAIRNLY_VARIANT: process.env.CAIRNLY_VARIANT,
    CAIRNLY_VARIANT_FILE: process.env.CAIRNLY_VARIANT_FILE,
    CAIRNLY_MESH_SECRET: process.env.CAIRNLY_MESH_SECRET,
  };
  const seen: Array<{ env: NodeJS.ProcessEnv }> = [];
  try {
    delete process.env.CAIRNLY_VARIANT;
    delete process.env.CAIRNLY_VARIANT_FILE;
    delete process.env.CAIRNLY_MESH_SECRET;

    const adapter = createLocalRuntimeCliAdapter(
      {
        devSourceRun: true,
        repoRuntimeDir: '/tmp/local-runtime',
      },
      {
        runSync: (_command, _args, options) => {
          seen.push({ env: options.env });
          return {
            status: 0,
            stdout: 'ok\n',
            stderr: '',
          };
        },
      },
    );

    await adapter.invoke(['status']);

    assert.equal(seen[0].env.CAIRNLY_VARIANT, 'dev');
    assert.equal(seen[0].env.CAIRNLY_MESH_SECRET, 'dev-mesh-secret-CHANGE-ME');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('packaged runtime launch strips ambient routing overrides', async () => {
  const previous = {
    API_GATEWAY_URL: process.env.API_GATEWAY_URL,
    DEV_MODE: process.env.DEV_MODE,
    INTERNET_PROBE_URL: process.env.INTERNET_PROBE_URL,
    REGISTRY_URL: process.env.REGISTRY_URL,
    RUNTIME_API_GATEWAY_URL: process.env.RUNTIME_API_GATEWAY_URL,
    RUNTIME_SUPABASE_URL: process.env.RUNTIME_SUPABASE_URL,
    RUNTIME_SUPABASE_ANON_KEY: process.env.RUNTIME_SUPABASE_ANON_KEY,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
    RUNTIME_INTERNET_PROBE_URL: process.env.RUNTIME_INTERNET_PROBE_URL,
    RUNTIME_REGISTRY_URL: process.env.RUNTIME_REGISTRY_URL,
    RUNTIME_WEB_CLIENT_BFF_URL: process.env.RUNTIME_WEB_CLIENT_BFF_URL,
    WEB_CLIENT_BFF_URL: process.env.WEB_CLIENT_BFF_URL,
    CAIRNLY_MESH_SECRET: process.env.CAIRNLY_MESH_SECRET,
    CAIRNLY_USER_TIMEZONE: process.env.CAIRNLY_USER_TIMEZONE,
    CAIRNLY_VARIANT: process.env.CAIRNLY_VARIANT,
    CAIRNLY_VARIANT_FILE: process.env.CAIRNLY_VARIANT_FILE,
  };
  const seen: Array<{ env: NodeJS.ProcessEnv }> = [];
  try {
    process.env.API_GATEWAY_URL = 'http://127.0.0.1:8000';
    process.env.DEV_MODE = 'true';
    process.env.INTERNET_PROBE_URL = 'http://127.0.0.1:9000';
    process.env.REGISTRY_URL = 'http://127.0.0.1:8001';
    process.env.RUNTIME_API_GATEWAY_URL = 'http://127.0.0.1:8000';
    process.env.RUNTIME_SUPABASE_URL = 'http://127.0.0.1:54321';
    process.env.RUNTIME_SUPABASE_ANON_KEY = 'stale-ambient-anon-key';
    process.env.SUPABASE_URL = 'http://127.0.0.1:54321';
    process.env.SUPABASE_ANON_KEY = 'stale-ambient-anon-key';
    process.env.RUNTIME_INTERNET_PROBE_URL = 'http://127.0.0.1:9000';
    process.env.RUNTIME_REGISTRY_URL = 'http://127.0.0.1:8001';
    process.env.RUNTIME_WEB_CLIENT_BFF_URL = 'http://127.0.0.1:3000';
    process.env.WEB_CLIENT_BFF_URL = 'http://127.0.0.1:3000';
    process.env.CAIRNLY_MESH_SECRET = 'stale-ambient-mesh-secret';
    process.env.CAIRNLY_USER_TIMEZONE = 'Etc/UTC';
    process.env.CAIRNLY_VARIANT = 'dev';
    process.env.CAIRNLY_VARIANT_FILE = '/tmp/stale-variant.json';

    const adapter = createLocalRuntimeCliAdapter(
      {
        runtimeBinary: '/tmp/cairnly-local-runtime',
        runtimeBinaryEnv: {
          RUNTIME_API_GATEWAY_URL: 'https://explicit-gateway.invalid',
          CAIRNLY_MESH_SECRET: 'explicit-stale-mesh-secret',
          CAIRNLY_USER_TIMEZONE: 'Europe/London',
          CAIRNLY_VARIANT: 'beta',
          CAIRNLY_VARIANT_FILE: '/tmp/explicit-stale-variant.json',
          RUNTIME_USER_TIMEZONE: 'Asia/Shanghai',
        },
      },
      {
        runSync: (_command, _args, options) => {
          seen.push({ env: options.env });
          return { status: 0, stdout: 'ok\n', stderr: '' };
        },
      },
    );

    await adapter.invoke(['status']);

    const constraintsFile = runtimeMinimalConstraintsFile();
    assert.equal(seen[0].env.API_GATEWAY_URL, undefined);
    assert.equal(seen[0].env.DEV_MODE, undefined);
    assert.equal(seen[0].env.INTERNET_PROBE_URL, undefined);
    assert.equal(seen[0].env.REGISTRY_URL, undefined);
    assert.equal(seen[0].env.RUNTIME_API_GATEWAY_URL, undefined);
    assert.equal(seen[0].env.RUNTIME_SUPABASE_URL, undefined);
    assert.equal(seen[0].env.RUNTIME_SUPABASE_ANON_KEY, undefined);
    assert.equal(seen[0].env.SUPABASE_URL, undefined);
    assert.equal(seen[0].env.SUPABASE_ANON_KEY, undefined);
    assert.equal(seen[0].env.RUNTIME_INTERNET_PROBE_URL, undefined);
    assert.equal(seen[0].env.RUNTIME_REGISTRY_URL, undefined);
    assert.equal(seen[0].env.RUNTIME_WEB_CLIENT_BFF_URL, undefined);
    assert.equal(seen[0].env.WEB_CLIENT_BFF_URL, undefined);
    assert.equal(seen[0].env.CAIRNLY_MESH_SECRET, undefined);
    assert.equal(seen[0].env.CAIRNLY_USER_TIMEZONE, undefined);
    assert.equal(seen[0].env.CAIRNLY_VARIANT, undefined);
    assert.equal(seen[0].env.CAIRNLY_VARIANT_FILE, undefined);
    assert.equal(seen[0].env.RUNTIME_USER_TIMEZONE, 'Asia/Shanghai');
    assert.equal(seen[0].env.PIP_CONSTRAINT, constraintsFile);
    assert.equal(seen[0].env.UV_CONSTRAINT, constraintsFile);
    assert.equal(seen[0].env.UV_INDEX_STRATEGY, 'first-index');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});


test('fetchRuntimeHealth aborts hung requests after the timeout', async () => {
  const { fetchRuntimeHealth } = await import('../../src/runtime-api/runtime.js');
  const hungFetch = ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as typeof fetch;

  // AbortSignal.timeout's internal timer is unref'ed; keep the loop alive.
  const keepAlive = setTimeout(() => {}, 5_000);
  const started = Date.now();
  const result = await fetchRuntimeHealth('http://127.0.0.1:1', hungFetch, 50);
  clearTimeout(keepAlive);
  assert.equal(result, null);
  assert.ok(Date.now() - started < 2_000, 'probe should abort promptly, not hang');
});

function cliResult(payload: Record<string, unknown>, status = 0): RuntimeCliInvokeResult {
  return { status, stdout: JSON.stringify(payload), stderr: '' };
}

const readyEndpoint = {
  ok: true, running: true, healthy: true, ready: true, pid: 42, port: 6123,
  token: 'cli-token', version: '1.2.3', variant: 'prod', storage_owner_id: 'owner-1',
};

test('malformed lifecycle output cannot leak credentials through an error', async () => {
  const secret = 'private-transport-credential';
  for (const stderr of ['', secret]) {
    const adapter = createLocalRuntimeCliAdapter({ runtimeBinary: '/isolated/runtime' }, {
      runSync: (_command, args) => args[0] === '--version'
        ? { status: 0, stdout: '1.2.3', stderr: '' }
        : { status: 0, stdout: `log line\n${JSON.stringify({ ...readyEndpoint, token: secret })}`, stderr },
    });
    await assert.rejects(adapter.ensureReady(), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JSON result/);
      assert.ok(!error.message.includes(secret));
      return true;
    });
  }
});

test('managed lifecycle delegates one transition to the CLI and never probes HTTP', async () => {
  const calls: string[][] = [];
  const adapter = createLocalRuntimeCliAdapter({
    runtimeBinary: '/isolated/runtime', scopeUserId: 'scope-user',
    expectedRuntimeVersion: '1.2.3', expectedRuntimeVariant: 'prod',
    fetchImpl: async () => { throw new Error('Managed lifecycle must not probe HTTP'); },
  }, { runSync: (_command, args, options) => {
    calls.push(args);
    if (args[0] === '--version') return { status: 0, stdout: '1.2.3', stderr: '' };
    if (args[0] === 'stop') return cliResult({ ok: true });
    if (args[0] === 'ensure') assert.ok(options.timeoutMs > 480_000);
    return cliResult(readyEndpoint);
  } });

  assert.equal(await adapter.ensureReady(), 'http://127.0.0.1:6123');
  assert.equal(adapter.authToken(), 'cli-token');
  assert.equal((await adapter.status()).ready, true);
  assert.equal(await adapter.restart(), 'http://127.0.0.1:6123');
  await adapter.stop();
  assert.equal(adapter.authToken(), null);
  assert.deepEqual(calls, [
    ['--version'],
    ['ensure', '--json', '--allow-pending', '--user-id', 'scope-user', '--expected-version', '1.2.3', '--expected-variant', 'prod'],
    ['status', '--json', '--user-id', 'scope-user'],
    ['ensure', '--json', '--allow-pending', '--user-id', 'scope-user', '--expected-version', '1.2.3', '--expected-variant', 'prod', '--restart'],
    ['stop', '--json', '--user-id', 'scope-user'],
  ]);
});

test('source mode asks the CLI to own reload startup with the source environment', async () => {
  const priorVariant = process.env.CAIRNLY_VARIANT;
  const priorFile = process.env.CAIRNLY_VARIANT_FILE;
  const priorReload = process.env.CAIRNLY_RUNTIME_NO_RELOAD;
  try {
    process.env.CAIRNLY_VARIANT = 'dev';
    delete process.env.CAIRNLY_VARIANT_FILE;
    delete process.env.CAIRNLY_RUNTIME_NO_RELOAD;
    const adapter = createLocalRuntimeCliAdapter({ devSourceRun: true, repoRuntimeDir: '/runtime/source' }, {
      runSync: (command, args, options) => {
        assert.equal(command, 'uv');
        assert.deepEqual(args, ['run', 'python', '-m', 'local_runtime', 'ensure', '--json', '--allow-pending', '--reload']);
        assert.equal(options.cwd, '/runtime/source');
        assert.equal(options.env.CAIRNLY_VARIANT, 'dev');
        return cliResult(readyEndpoint);
      },
    });
    await adapter.ensureReady();
  } finally {
    for (const [key, value] of Object.entries({ CAIRNLY_VARIANT: priorVariant, CAIRNLY_VARIANT_FILE: priorFile, CAIRNLY_RUNTIME_NO_RELOAD: priorReload })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('CLI readiness and connectivity fields survive status serialization', () => {
  const raw = {
    running: true, healthy: true, ready: false, pid: 42, port: 6123,
    lock_path: '/runtime/instance/runtime.lock', version: '1.2.3',
    ready_error: { error: 'migration_failed_terminal', message: 'Migration failed', request_id: 'request-1', details: { step: 3 } },
    gateway_reachable: null, connectivity: { observed: {}, effective: {} },
  };
  assert.deepEqual(serializeRuntimeStatusJson(parseRuntimeStatusJson(JSON.stringify(raw))), raw);
});

for (const operation of ['ensureReady', 'restart', 'stop', 'freshInstallAndStart'] as const) {
  test(`${operation} preserves structured CLI failure without reinstalling or retrying`, async () => {
    const commands: string[] = [];
    const adapter = createLocalRuntimeCliAdapter({
      runtimeBinary: '/isolated/runtime',
      repairRuntime: () => { throw new Error('Must not repair a daemon error'); },
    }, { runSync: (_command, args) => {
      commands.push(args[0]!);
      if (args[0] === '--version') return { status: 0, stdout: '1.2.3', stderr: '' };
      return cliResult({ ok: false, error: 'migration_failed_terminal', message: 'Migration failed',
        request_id: 'req-1', details: { step: 'database' } }, 3);
    } });
    await assert.rejects(adapter[operation](), (error: unknown) => {
      assert.ok(error instanceof RuntimeReadyError);
      assert.equal(error.code, 'migration_failed_terminal');
      assert.equal(error.request_id, 'req-1');
      assert.deepEqual(error.details, { step: 'database' });
      return true;
    });
    assert.deepEqual(commands, operation === 'stop' || operation === 'freshInstallAndStart'
      ? ['stop'] : ['--version', 'ensure']);
  });
}

for (const stdout of ['', 'null', '[]', 'daemon log\n{}', '{"ok":true}']) {
  test(`ensure rejects an invalid CLI endpoint: ${JSON.stringify(stdout)}`, async () => {
    const adapter = createLocalRuntimeCliAdapter({ devSourceRun: true }, {
      runSync: () => ({ status: 0, stdout, stderr: '' }),
    });
    await assert.rejects(adapter.ensureReady(), /Runtime CLI/);
  });
}

test('status invokes the CLI directly without warming, restoring or caching a probe', async () => {
  let count = 0;
  const adapter = createLocalRuntimeCliAdapter({ runtimeBinary: '/isolated/runtime' }, {
    runSync: (_command, args) => {
      assert.deepEqual(args, ['status', '--json']);
      return cliResult({ ...readyEndpoint, token: `token-${++count}` });
    },
  });
  assert.equal((await adapter.status()).authToken, 'token-1');
  assert.equal((await adapter.status()).authToken, 'token-2');
  assert.equal(adapter.authToken(), null, 'status does not adopt a connection');
});

test('a shared adapter picks up Desktop MCP metadata published after construction', async () => {
  const keys = ['CAIRNLY_DESKTOP_MCP_URL', 'CAIRNLY_DESKTOP_MCP_TOKEN'] as const;
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const seen: NodeJS.ProcessEnv[] = [];
  try {
    for (const key of keys) delete process.env[key];
    const adapter = createLocalRuntimeCliAdapter({
      devSourceRun: true, runtimeBinaryEnv: { CAIRNLY_RUNTIME_INSTANCE_ID: 'fixed-instance' },
    }, { runSync: (_command, _args, options) => {
      seen.push(options.env);
      return cliResult(readyEndpoint);
    } });
    process.env.CAIRNLY_DESKTOP_MCP_URL = 'http://127.0.0.1:7412/mcp';
    process.env.CAIRNLY_DESKTOP_MCP_TOKEN = 'test-host-token';
    await adapter.ensureReady();
    assert.equal(seen[0].CAIRNLY_DESKTOP_MCP_URL, process.env.CAIRNLY_DESKTOP_MCP_URL);
    assert.equal(seen[0].CAIRNLY_DESKTOP_MCP_TOKEN, 'test-host-token');
    assert.equal(seen[0].CAIRNLY_RUNTIME_INSTANCE_ID, 'fixed-instance');
    for (const key of keys) delete process.env[key];
    await adapter.status();
    assert.equal(seen[1].CAIRNLY_DESKTOP_MCP_TOKEN, undefined);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
});

test('changed launcher preparation requests an atomic CLI restart', async () => {
  const order: string[] = [];
  const adapter = createLocalRuntimeCliAdapter({
    devSourceRun: true,
    prepareRuntimeMetadata: () => { order.push('metadata'); },
    prepareRuntime: () => { order.push('prepare'); return true; },
  }, { runSync: (_command, args) => {
    assert.ok(args.includes('--restart'));
    order.push('ensure');
    return cliResult(readyEndpoint);
  } });
  await adapter.ensureReady();
  assert.deepEqual(order, ['metadata', 'prepare', 'ensure']);
});

test('explicit fresh install waits for CLI stop before replacing launcher files', async () => {
  const calls: string[] = [];
  const adapter = createLocalRuntimeCliAdapter({
    runtimeBinary: '/isolated/runtime', repairRuntime: (reason) => { calls.push(reason); },
  }, { runSync: (_command, args) => {
    calls.push(args[0]!);
    if (args[0] === '--version') return { status: 0, stdout: '1.2.3', stderr: '' };
    return cliResult(args[0] === 'stop' ? { ok: true } : readyEndpoint);
  } });
  await adapter.freshInstallAndStart();
  assert.deepEqual(calls, ['stop', 'fresh_install', '--version', 'ensure']);
});

test('stop during launcher preparation cancels startup and cannot leave a late daemon', async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const commands: string[] = [];
  const adapter = createLocalRuntimeCliAdapter({
    devSourceRun: true,
    prepareRuntime: async () => { entered.resolve(); await release.promise; return false; },
  }, { runSync: (_command, args) => {
    const command = args.includes('stop') ? 'stop' : 'ensure';
    commands.push(command);
    return cliResult(command === 'stop' ? { ok: true } : readyEndpoint);
  } });
  const startup = assert.rejects(adapter.ensureReady(), { code: 'runtime_start_cancelled' });
  await entered.promise;
  const stop = adapter.stop();
  assert.deepEqual(commands, []);
  release.resolve();
  await Promise.all([startup, stop]);
  assert.deepEqual(commands, ['stop']);
  assert.equal(adapter.authToken(), null);
});

test('ensure after an in-flight stop requests a new endpoint', async () => {
  const commands: string[] = [];
  const adapter = createLocalRuntimeCliAdapter({ devSourceRun: true }, {
    runSync: (_command, args) => {
      const command = args.includes('stop') ? 'stop' : 'ensure';
      commands.push(command);
      return cliResult(command === 'stop' ? { ok: true } : readyEndpoint);
    },
  });
  const stop = adapter.stop();
  const ensure = adapter.ensureReady();
  await stop;
  assert.equal(await ensure, 'http://127.0.0.1:6123');
  assert.deepEqual(commands, ['stop', 'ensure']);
});

test('an explicit queued restart still runs after a failed ensure', async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  let attempts = 0;
  const adapter = createLocalRuntimeCliAdapter({
    devSourceRun: true,
    prepareRuntime: async () => {
      if (++attempts === 1) { entered.resolve(); await release.promise; throw new Error('preparation failed'); }
      return false;
    },
  }, { runSync: (_command, args) => {
    assert.ok(args.includes('--restart'));
    return cliResult(readyEndpoint);
  } });
  const failed = assert.rejects(adapter.ensureReady(), /preparation failed/);
  await entered.promise;
  const restart = adapter.restart();
  release.resolve();
  await failed;
  assert.equal(await restart, 'http://127.0.0.1:6123');
});

for (const [first, next, expected] of [
  ['ensureReady', 'ensureReady', ['ensure']],
  ['ensureReady', 'restart', ['ensure', 'restart']],
  ['restart', 'ensureReady', ['restart']],
  ['restart', 'restart', ['restart']],
  ['ensureReady', 'freshInstallAndStart', ['ensure', 'stop', 'repair', 'ensure']],
  ['restart', 'freshInstallAndStart', ['restart', 'stop', 'repair', 'ensure']],
  ['freshInstallAndStart', 'ensureReady', ['stop', 'repair', 'ensure']],
  ['freshInstallAndStart', 'restart', ['stop', 'repair', 'ensure']],
] as const) {
  test(`${next} during ${first} preserves explicit intent and coalesces redundant requests`, async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const commands: string[] = [];
    let preparations = 0;
    const adapter = createLocalRuntimeCliAdapter({
      runtimeBinary: '/isolated/runtime',
      prepareRuntime: async () => {
        if (++preparations === 1) { entered.resolve(); await release.promise; }
        return false;
      },
      repairRuntime: () => { commands.push('repair'); },
    }, { runSync: (_command, args) => {
      if (args[0] === '--version') return { status: 0, stdout: '1.2.3', stderr: '' };
      commands.push(args.includes('--restart') ? 'restart' : args[0]!);
      return cliResult(args[0] === 'stop' ? { ok: true } : readyEndpoint);
    } });
    const started = adapter[first]();
    await entered.promise;
    const queued = adapter[next]();
    release.resolve();
    assert.deepEqual(await Promise.all([started, queued]), ['http://127.0.0.1:6123', 'http://127.0.0.1:6123']);
    assert.deepEqual(commands, expected);
  });
}

test('attached runtimes keep their external URL and never stop a process', async () => {
  const requests: string[] = [];
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return Response.json({ ok: true, ready: true });
  };
  try {
    const adapter = createAttachedRuntimeCliAdapter('http://external-runtime:6123');
    assert.equal(await adapter.ensureReady(), 'http://external-runtime:6123');
    await adapter.stop();
    assert.ok(requests.every(url => !url.includes('shutdown')));
  } finally { globalThis.fetch = priorFetch; }
});

test('a pending daemon automatically connects through ensure and adopts its token only when ready', async () => {
  const pending = deferred<void>();
  let ready = false;
  const calls: string[][] = [];
  const running = { running: true, healthy: false, ready: false, pid: 123, port: 6110,
    startup: { phase: 'migrating', elapsed_seconds: 481, expected_seconds: 480, delayed: true } };
  const adapter = createLocalRuntimeCliAdapter({
    devSourceRun: true, repoRuntimeDir: '/tmp/runtime',
    onBootstrapEvent(event) {
      if (event.detail?.startup) pending.resolve();
    },
  }, {
    startupPollIntervalMs: 5,
    runSync(_cmd, args) {
      calls.push(args);
      const payload = ready ? { ...running, healthy: true, ready: true, token: 'late-token' }
        : { ...running, pending: true };
      return { status: 0, stdout: JSON.stringify({ ok: true, ...payload }), stderr: '' };
    },
  });
  const connecting = adapter.ensureReady();
  await pending.promise;
  assert.equal(adapter.authToken(), null);
  ready = true;
  assert.equal(await connecting, 'http://127.0.0.1:6110');
  assert.equal(adapter.authToken(), 'late-token');
  assert.equal(calls.filter(args => args.includes('ensure')).length, 2);
  assert.ok(calls.every(args => !args.includes('--restart')));
  adapter.closeStatusMonitor?.();
});

for (const action of ['stop', 'cancelStartup'] as const) {
  test(`${action} releases a pending connection without a late adoption`, async () => {
    const entered = deferred<void>();
    const calls: string[][] = [];
    const adapter = createLocalRuntimeCliAdapter({
      devSourceRun: true,
      onBootstrapEvent: event => { if (event.detail?.startup) entered.resolve(); },
    }, { startupPollIntervalMs: 5, runSync: (_cmd, args) => {
      calls.push(args);
      return cliResult(args.includes('stop') ? { ok: true } : {
        ok: true, pending: true, running: true, healthy: false, ready: false,
        startup: { phase: 'migrating', delayed: true },
      });
    } });
    const startup = assert.rejects(adapter.ensureReady(), { code: 'runtime_start_cancelled' });
    await entered.promise;
    await adapter[action]?.();
    await startup;
    assert.equal(adapter.authToken(), null);
    assert.equal(calls.filter(args => args.includes('ensure')).length, 1);
    assert.equal(calls.filter(args => args.includes('stop')).length, action === 'stop' ? 1 : 0);
  });
}

for (const code of ['runtime_start_failed', 'migration_failed_terminal']) {
  test(`pending startup surfaces ${code} immediately`, async () => {
    let calls = 0;
    const adapter = createLocalRuntimeCliAdapter({ devSourceRun: true }, {
      startupPollIntervalMs: 5, runSync: (_cmd, args) => {
        calls++;
        return cliResult(args.includes('ensure') ? {
          ok: true, pending: true, running: true, healthy: false,
        } : { ok: false, error: code, message: 'Startup failed', retryable: false });
      },
    });
    await assert.rejects(adapter.ensureReady(), { code, retryable: false });
    assert.equal(calls, 2);
  });
}

test('quit cancels an already queued restart before it can launch a late daemon', async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const commands: string[][] = [];
  const adapter = createLocalRuntimeCliAdapter({ devSourceRun: true,
    prepareRuntime: async () => { entered.resolve(); await release.promise; return false; },
  }, { runSync: (_cmd, args) => { commands.push(args); return cliResult(readyEndpoint); } });
  const ensure = assert.rejects(adapter.ensureReady(), { code: 'runtime_start_cancelled' });
  await entered.promise;
  const restart = assert.rejects(adapter.restart(), { code: 'runtime_start_cancelled' });
  adapter.cancelStartup?.();
  release.resolve();
  await Promise.all([ensure, restart]);
  assert.deepEqual(commands, []);
});

test('a repeated restart while observing joins the same pending replacement', async () => {
  const entered = deferred<void>();
  let ready = false;
  let replacements = 0;
  const adapter = createLocalRuntimeCliAdapter({ devSourceRun: true,
    onBootstrapEvent: event => { if (event.detail?.startup) entered.resolve(); },
  }, { startupPollIntervalMs: 5, runSync: (_cmd, args) => {
    if (args.includes('--restart')) replacements++;
    return cliResult(ready ? readyEndpoint : { ok: true, running: true, healthy: false, pending: true });
  } });
  const first = adapter.restart();
  await entered.promise;
  const second = adapter.restart();
  ready = true;
  assert.deepEqual(await Promise.all([first, second]), ['http://127.0.0.1:6123', 'http://127.0.0.1:6123']);
  assert.equal(replacements, 1);
});

test('fetchRuntimeActivity uses the authenticated activity endpoint', async () => {
  const { configureRuntimeAuthToken } = await import('../../src/core/runtime-auth.js');
  const { fetchRuntimeActivity } = await import('../../src/runtime-api/runtime.js');
  const runtimeUrl = 'http://127.0.0.1:7123/';
  let requestedUrl = '';
  let requestedHeaders = new Headers();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    requestedUrl = String(input);
    requestedHeaders = new Headers(init?.headers);
    return new Response(JSON.stringify({
      active: false,
      turns: 0,
      background_tasks: 0,
      waiting_for_input: 0,
      running_chats: [],
      waiting_for_input_chats: [],
    }), { status: 200 });
  }) as typeof fetch;

  configureRuntimeAuthToken('activity-token', runtimeUrl);
  try {
    const activity = await fetchRuntimeActivity(runtimeUrl, fetchImpl);
    assert.equal(requestedUrl, 'http://127.0.0.1:7123/api/runtime/activity');
    assert.equal(requestedHeaders.get('Authorization'), 'Bearer activity-token');
    assert.ok(requestedHeaders.get('X-Cairnly-Client-Name'));
    assert.equal(activity?.active, false);
  } finally {
    configureRuntimeAuthToken(null, runtimeUrl);
  }
});
