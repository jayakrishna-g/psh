import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  createLocalRuntimeCliAdapter,
  type RuntimeCliInvokeResult,
} from '../../src/node-runtime/runtime-cli.js';
import {
  ensureRuntime,
  type RuntimeEnsureEvent,
} from '../../src/node-runtime/ensure-runtime.js';
import {
  packagedRuntimeInstallDir,
  runtimeBootstrapOptions,
  runtimeInstanceDir,
  runtimeInstanceIdHash,
  runtimeRegistryRecordPath,
  type EnsureRuntimeOptions,
  type RuntimeBootstrapEvent,
} from '../../src/node-runtime/runtime-bootstrap.js';
import { packagedRuntimeBinaryPath, runtimePlatformKey } from '../../src/node-runtime/runtime-binary.js';
import type { InstallManagedToolchainOptions, ToolchainInstallResult } from '../../src/node-runtime/toolchain/index.js';
import { variant as currentVariant } from '../../src/node-runtime/variant.js';

const RUNTIME_VERSION = '99.100.0-e2e.1';
const CLIENT_UID = 'simple-client-e2e-uid';
const PORT = 61234;
const PREREQ_LOCK = {
  uv: { version: '0.11.11' },
  python: { version: '3.13.0' },
  node: { version: '24.15.0' },
  git: { version: '2.51.0' },
} as const;

type RuntimeEnvSnapshot = Record<string, string | undefined>;

type HarnessOptions = {
  writeBinary?: boolean;
  warmFailure?: boolean;
  warmFailuresBeforeSuccess?: number;
  warmFailureStderr?: string;
  restoreFailure?: boolean;
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class SimpleRuntimeClientHarness {
  readonly packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-simple-client-package-'));
  readonly runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-simple-client-runtime-'));
  readonly cairnlyHome = `${this.runtimeHome}-cairnly-home`;
  readonly events: RuntimeBootstrapEvent[] = [];
  readonly runCalls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  readonly spawnCalls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  readonly previousEnv: RuntimeEnvSnapshot;

  warmFailure: boolean;
  warmFailuresRemaining: number;
  warmFailureStderr: string;
  restoreFailure: boolean;
  restoreCalls = 0;
  lazyInstallCalls = 0;
  stopped = false;
  spawned = false;

  constructor(options: HarnessOptions = {}) {
    this.previousEnv = captureRuntimeEnv();
    this.warmFailure = options.warmFailure ?? false;
    this.warmFailuresRemaining = options.warmFailuresBeforeSuccess ?? (this.warmFailure ? Number.POSITIVE_INFINITY : 0);
    this.warmFailureStderr = options.warmFailureStderr ?? '/pyapp/bin/python3: No module named local_runtime\n';
    this.restoreFailure = options.restoreFailure ?? false;
    setRuntimeEnv(this.runtimeHome, this.cairnlyHome);
    if (options.writeBinary !== false) {
      writeExecutable(this.packagedBinaryPath(), 'fake packaged runtime\n');
    }
  }

  cleanup(): void {
    restoreRuntimeEnv(this.previousEnv);
    rmSync(this.packageRoot, { recursive: true, force: true });
    rmSync(this.runtimeHome, { recursive: true, force: true });
    rmSync(this.cairnlyHome, { recursive: true, force: true });
  }

  baseOptions(): EnsureRuntimeOptions {
    return {
      clientName: 'desktop',
      clientVersion: RUNTIME_VERSION,
      requiredRuntimeVersion: RUNTIME_VERSION,
      clientUid: CLIENT_UID,
      runtimeBinaryPackageRoot: this.packageRoot,
      runtimeBinaryResourceRoot: null,
      packagedRuntimeRequired: true,
      fetchImpl: this.fetchImpl,
      onProgress: (event) => {
        this.events.push(event);
      },
    };
  }

  createClient() {
    const bootstrap = runtimeBootstrapOptions(this.baseOptions());
    const adapter = createLocalRuntimeCliAdapter(
      {
        ...bootstrap,
        fetchImpl: this.fetchImpl,
      },
      {
        runSync: (command, args, options) => this.runSync(command, args, options),
      },
    );
    return { bootstrap, adapter };
  }

  packagedBinaryPath(): string {
    return packagedRuntimeBinaryPath({
      packageRoot: this.packageRoot,
      command: currentVariant.runtimeCommand,
    });
  }

  instanceId(): string {
    return runtimeInstanceIdHash(this.baseOptions());
  }

  instanceDir(): string {
    return runtimeInstanceDir(this.baseOptions());
  }

  lockPath(): string {
    return join(this.instanceDir(), 'runtime.lock');
  }

  registryPath(): string {
    return runtimeRegistryRecordPath(this.baseOptions());
  }

  obsoleteVersionConfigPath(): string {
    return join(this.runtimeHome, 'versions', RUNTIME_VERSION, 'config.json');
  }

  pyappInstallDir(): string {
    return packagedRuntimeInstallDir(this.baseOptions());
  }

  writeLock(overrides: Record<string, unknown> = {}): void {
    const payload = {
      pid: process.pid,
      port: PORT,
      started_at: '2026-06-27T00:00:00.000Z',
      version: RUNTIME_VERSION,
      token: 'simple-client-token',
      client_id: 'desktop',
      client_uid: CLIENT_UID,
      client_uid_hash: 'test-client-hash',
      runtime_instance_id: this.instanceId(),
      platform_key: runtimePlatformKey(),
      ...overrides,
    };
    mkdirSync(dirname(this.lockPath()), { recursive: true });
    writeFileSync(this.lockPath(), JSON.stringify(payload), 'utf-8');
  }

  writeInvalidLock(): void {
    mkdirSync(dirname(this.lockPath()), { recursive: true });
    writeFileSync(this.lockPath(), '{not-json', 'utf-8');
  }

  phases(): string[] {
    return this.events.map((event) => event.phase);
  }

  runSync(
    command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv },
  ): RuntimeCliInvokeResult {
    this.runCalls.push({ command, args, env: options.env });
    const subcommand = args[0];
    if (subcommand === '--version') {
      if (this.warmFailuresRemaining > 0) {
        if (Number.isFinite(this.warmFailuresRemaining)) {
          this.warmFailuresRemaining -= 1;
        }
        return {
          status: 1,
          stdout: '',
          stderr: this.warmFailureStderr,
        };
      }
      mkdirSync(String(options.env['PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME']), { recursive: true });
      return { status: 0, stdout: `${RUNTIME_VERSION}\n`, stderr: '' };
    }
    if (subcommand === 'self' && args[1] === 'restore') {
      this.restoreCalls += 1;
      if (this.restoreFailure) {
        return { status: 1, stdout: '', stderr: 'restore failed\n' };
      }
      return { status: 0, stdout: 'restored\n', stderr: '' };
    }
    if (subcommand === 'stop') {
      this.stopped = true;
      rmSync(this.lockPath(), { force: true });
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (subcommand === 'self' && args[1] === 'pip') {
      // Lazy dependency install (`self pip install -r <constraints>`).
      this.lazyInstallCalls += 1;
      return { status: 0, stdout: '', stderr: '' };
    }
    if (subcommand === 'status') {
      return { status: 0, stderr: '', stdout: JSON.stringify({ running: existsSync(this.lockPath()), ready: false }) };
    }
    if (subcommand === 'ensure') {
      if (!existsSync(this.lockPath())) this.spawn(command, args, options);
      return { status: 0, stderr: '', stdout: JSON.stringify({
        ok: true, running: true, healthy: true, ready: true,
        pid: process.pid, port: PORT, token: 'simple-client-token',
      }) };
    }
    throw new Error(`Unexpected launcher command: ${args.join(' ')}`);
  }

  spawn(command: string, args: string[], options: { env: NodeJS.ProcessEnv }): void {
    this.spawned = true;
    this.spawnCalls.push({ command, args, env: options.env });
    this.writeLock({
      pid: process.pid,
      version: RUNTIME_VERSION,
    });
  }

  fetchImpl = async (): Promise<Response> => {
    throw new Error('Managed clients must use the Runtime CLI result');
  };
}

test('simple client prepares the launcher and asks the CLI to reuse its daemon', async () => {
  const harness = new SimpleRuntimeClientHarness();
  try {
    harness.writeLock();
    mkdirSync(dirname(harness.obsoleteVersionConfigPath()), { recursive: true });
    writeFileSync(harness.obsoleteVersionConfigPath(), '{}', 'utf-8');
    const { adapter } = harness.createClient();

    const url = await adapter.ensureReady();

    assert.equal(url, `http://127.0.0.1:${PORT}`);
    assert.equal(adapter.authToken(), 'simple-client-token');
    assert.equal(harness.spawnCalls.length, 0);
    assert.deepEqual(harness.runCalls.map(call => call.args[0]), ['--version', 'ensure']);
    assert.equal(existsSync(harness.obsoleteVersionConfigPath()), false);
    assert.equal(existsSync(harness.registryPath()), true);
    assert.ok(harness.phases().includes('runtime_ready'));
    assert.ok(harness.phases().includes('verifying_packaged_runtime'));
  } finally {
    harness.cleanup();
  }
});

test('simple client cold start stages packaged runtime, warms PyApp, spawns, and writes registry', async () => {
  const harness = new SimpleRuntimeClientHarness();
  try {
    const { adapter } = harness.createClient();

    const url = await adapter.ensureReady();

    assert.equal(url, `http://127.0.0.1:${PORT}`);
    assert.equal(harness.spawnCalls.length, 1);
    assert.deepEqual(harness.runCalls.map((call) => call.args[0]), ['--version', 'ensure']);
    assert.equal(existsSync(harness.obsoleteVersionConfigPath()), false);
    assert.equal(existsSync(harness.registryPath()), true);
    assert.equal(JSON.parse(readFileSync(harness.registryPath(), 'utf-8')).pyapp.state, 'ready');
    assert.ok(harness.phases().includes('runtime_bootstrapping'));
    assert.ok(harness.phases().includes('verifying_packaged_runtime'));
    assert.ok(harness.phases().includes('configuring_runtime'));
    assert.ok(harness.phases().includes('warming_packaged_runtime'));
    assert.ok(harness.phases().includes('spawning_runtime'));
    assert.ok(harness.phases().includes('runtime_ready'));
  } finally {
    harness.cleanup();
  }
});

test('simple client ensureRuntime emits process and readiness setup phases', async () => {
  const harness = new SimpleRuntimeClientHarness();
  try {
    const setupEvents: RuntimeEnsureEvent[] = [];
    const bootstrap = runtimeBootstrapOptions(harness.baseOptions());

    const result = await ensureRuntime({
      clientName: 'desktop',
      clientVersion: RUNTIME_VERSION,
      requiredRuntimeVersion: RUNTIME_VERSION,
      clientUid: CLIENT_UID,
      runtimeBootstrapOptions: {
        ...bootstrap,
        fetchImpl: harness.fetchImpl,
      },
      runtimeCliTestHooks: {
        runSync: (command, args, options) => harness.runSync(command, args, options),
      },
      prereqs: { mode: 'disabled' },
      onEvent: (event) => setupEvents.push(event),
    });

    assert.equal(result.runtimeUrl, `http://127.0.0.1:${PORT}`);
    assert.deepEqual(
      setupEvents
        .filter((event) => event.stage === 'runtime')
        .map((event) => event.phase),
      [
        'bootstrapping',
        'spawning',
        'ready',
      ],
    );
  } finally {
    harness.cleanup();
  }
});

test('simple client setup starts runtime without waiting for prereqs and keeps two-download cap', async () => {
  const harness = new SimpleRuntimeClientHarness();
  try {
    const order: string[] = [];
    const events: RuntimeEnsureEvent[] = [];
    let seenConcurrency = 0;
    let runtimeSpawned!: () => void;
    const runtimeSpawnedPromise = new Promise<void>((resolve) => { runtimeSpawned = resolve; });
    const backgroundSettled = deferred<ToolchainInstallResult>();
    const originalSpawn = harness.spawn.bind(harness);
    harness.spawn = (command, args, options) => {
      order.push('runtime:spawn');
      originalSpawn(command, args, options);
      runtimeSpawned();
    };
    const { adapter } = harness.createClient();

    const result = await ensureRuntime({
      clientName: 'desktop',
      clientVersion: RUNTIME_VERSION,
      requiredRuntimeVersion: RUNTIME_VERSION,
      clientUid: CLIENT_UID,
      runtimeCliAdapter: adapter,
      prereqs: {
        mode: 'required',
        staleCleanup: true,
        lock: PREREQ_LOCK,
        tools: ['uv', 'python', 'node', 'git'],
        maxConcurrentDownloads: 2,
      },
      onEvent: (event) => {
        events.push(event);
      },
      testHooks: {
        async installManagedToolchain(options: InstallManagedToolchainOptions) {
          seenConcurrency = options.maxConcurrentDownloads ?? 0;
          order.push('prereqs:downloading');
          options.onProgress?.({
            tools: [
              {
                name: 'uv',
                version: PREREQ_LOCK.uv.version,
                status: 'downloading',
                bytes: 1,
                total: 10,
                bytesPerSecond: 100,
                elapsedMs: 10,
                url: 'https://fake-artifacts.local/uv.tar.gz',
              },
              {
                name: 'python',
                version: PREREQ_LOCK.python.version,
                status: 'downloading',
                bytes: 1,
                total: 10,
                bytesPerSecond: 100,
                elapsedMs: 10,
                url: 'https://fake-artifacts.local/python.tar.gz',
              },
            ],
            overall: { bytes: 2, total: 20, fraction: 0.1 },
          });
          await runtimeSpawnedPromise;
          order.push('prereqs:done');
          return { installed: ['uv', 'python'], unchanged: ['node', 'git'] };
        },
        onManagedPrereqsBackgroundSettled: backgroundSettled.resolve,
        onManagedPrereqsBackgroundFailed: backgroundSettled.reject,
      },
    });
    const prereqs = await backgroundSettled.promise;

    assert.equal(result.runtimeUrl, `http://127.0.0.1:${PORT}`);
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.deepEqual(prereqs, { installed: ['uv', 'python'], unchanged: ['node', 'git'] });
    assert.equal(seenConcurrency, 2);
    assert.equal(harness.spawnCalls.length, 1);
    assert.ok(order.indexOf('runtime:spawn') < order.indexOf('prereqs:done'));
    assert.ok(events.some((event) => event.stage === 'prereq' && event.phase === 'downloading'));
    assert.ok(events.some((event) => event.stage === 'runtime' && event.phase === 'ready'));
  } finally {
    harness.cleanup();
  }
});

test('simple client cold start lets PyApp check an existing install directory', async () => {
  const harness = new SimpleRuntimeClientHarness();
  try {
    const { bootstrap, adapter } = harness.createClient();
    mkdirSync(harness.pyappInstallDir(), { recursive: true });

    await adapter.ensureReady();

    assert.equal(harness.spawnCalls.length, 1);
    assert.equal(harness.runCalls.filter((call) => call.args[0] === '--version').length, 1);
    assert.ok(harness.events.some((event) =>
      event.phase === 'warming_packaged_runtime'
      && event.message === 'Warming packaged runtime'
      && event.detail?.installDir === bootstrap.runtimeBinaryEnv?.['PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME']
      && event.detail?.installDirExists === true,
    ));
  } finally {
    harness.cleanup();
  }
});

test('simple client reuses an already-staged warm runtime binary before spawning', async () => {
  const harness = new SimpleRuntimeClientHarness();
  try {
    const { bootstrap: { runtimeBinary }, adapter } = harness.createClient();
    assert.ok(runtimeBinary);
    writeExecutable(runtimeBinary, readFileSync(harness.packagedBinaryPath(), 'utf-8'));

    await adapter.ensureReady();

    assert.equal(harness.spawnCalls.length, 1);
    assert.equal(harness.runCalls.filter((call) => call.args[0] === '--version').length, 1);
    assert.ok(harness.events.some((event) =>
      event.phase === 'verifying_packaged_runtime'
      && event.message === 'Packaged runtime staged'
      && event.detail?.staged === false,
    ));
    assert.ok(harness.events.some((event) =>
      event.phase === 'warming_packaged_runtime'
      && event.message === 'Warming packaged runtime',
    ));
  } finally {
    harness.cleanup();
  }
});

test('simple client restages stale packaged binary and warms PyApp again', async () => {
  const harness = new SimpleRuntimeClientHarness();
  try {
    const { bootstrap: { runtimeBinary }, adapter } = harness.createClient();
    assert.ok(runtimeBinary);
    writeExecutable(runtimeBinary, 'stale staged runtime\n');

    await adapter.ensureReady();

    assert.equal(readFileSync(runtimeBinary, 'utf-8'), readFileSync(harness.packagedBinaryPath(), 'utf-8'));
    assert.equal(harness.runCalls.filter((call) => call.args[0] === '--version').length, 1);
    assert.ok(harness.events.some((event) =>
      event.phase === 'verifying_packaged_runtime'
      && event.message === 'Packaged runtime staged'
      && event.detail?.staged === true,
    ));
  } finally {
    harness.cleanup();
  }
});

test('simple client restores PyApp install once and retries warm-up', async () => {
  const harness = new SimpleRuntimeClientHarness({ warmFailuresBeforeSuccess: 1 });
  try {
    const { adapter } = harness.createClient();

    await adapter.ensureReady();

    assert.equal(harness.runCalls.filter((call) => call.args[0] === '--version').length, 2);
    assert.equal(harness.restoreCalls, 1);
    assert.ok(harness.events.some((event) =>
      event.phase === 'warming_packaged_runtime'
      && event.message === 'Restoring packaged runtime install',
    ));
    assert.ok(harness.events.some((event) =>
      event.phase === 'warming_packaged_runtime'
      && event.message === 'Retrying packaged runtime warm-up after restore',
    ));
  } finally {
    harness.cleanup();
  }
});

test('simple client records PyApp warm-up failure and does not spawn runtime', async () => {
  const harness = new SimpleRuntimeClientHarness({ warmFailure: true });
  try {
    const { adapter } = harness.createClient();

    await assert.rejects(
      () => adapter.ensureReady(),
      /Runtime install warm-up failed: .*No module named local_runtime/,
    );

    assert.equal(harness.spawnCalls.length, 0);
    const registry = JSON.parse(readFileSync(harness.registryPath(), 'utf-8'));
    assert.equal(registry.pyapp.state, 'failed');
    assert.match(registry.pyapp.lastFailureReason, /No module named local_runtime/);
  } finally {
    harness.cleanup();
  }
});

test('simple client preserves the final Python exception from long warm-up output', async () => {
  const finalException = "ImportError: cannot import name 'task_redis_prefix' from 'fastmcp.server.tasks.keys'";
  const harness = new SimpleRuntimeClientHarness({
    warmFailure: true,
    warmFailureStderr: `${'dependency warning\n'.repeat(180)}${finalException}\n`,
  });
  try {
    const { adapter } = harness.createClient();

    await assert.rejects(
      () => adapter.ensureReady(),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Runtime install warm-up failed:/);
        assert.match(error.message, /output truncated/);
        assert.match(error.message, /task_redis_prefix/);
        return true;
      },
    );

    assert.equal(harness.spawnCalls.length, 0);
    const registry = JSON.parse(readFileSync(harness.registryPath(), 'utf-8'));
    assert.match(registry.pyapp.lastFailureReason, /task_redis_prefix/);
  } finally {
    harness.cleanup();
  }
});

test('simple client fails closed when packaged runtime binary is missing on cold start', async () => {
  const harness = new SimpleRuntimeClientHarness({ writeBinary: false });
  try {
    const { adapter } = harness.createClient();

    await assert.rejects(
      () => adapter.ensureReady(),
      /Packaged runtime binary is missing.*Reinstall Cairnly Desktop/,
    );

    assert.equal(harness.spawnCalls.length, 0);
    assert.equal(harness.runCalls.length, 0);
  } finally {
    harness.cleanup();
  }
});

function captureRuntimeEnv(): RuntimeEnvSnapshot {
  return {
    PATH: process.env.PATH,
    CAIRNLY_HOME: process.env.CAIRNLY_HOME,
    CAIRNLY_DATA_DIR: process.env.CAIRNLY_DATA_DIR,
    CAIRNLY_RUNTIME_HOME: process.env.CAIRNLY_RUNTIME_HOME,
    CAIRNLY_LOG_DIR: process.env.CAIRNLY_LOG_DIR,
    CAIRNLY_RUNTIME_LOG_DIR: process.env.CAIRNLY_RUNTIME_LOG_DIR,
    CAIRNLY_RUNTIME_INSTANCE_DIR: process.env.CAIRNLY_RUNTIME_INSTANCE_DIR,
    CAIRNLY_RUNTIME_LOG_ID: process.env.CAIRNLY_RUNTIME_LOG_ID,
    CAIRNLY_RUNTIME_PLATFORM_KEY: process.env.CAIRNLY_RUNTIME_PLATFORM_KEY,
    CAIRNLY_RUNTIME_CONFIG: process.env.CAIRNLY_RUNTIME_CONFIG,
  };
}

function setRuntimeEnv(runtimeHome: string, cairnlyHome: string): void {
  process.env.PATH = '/usr/bin:/bin';
  process.env.CAIRNLY_HOME = cairnlyHome;
  process.env.CAIRNLY_RUNTIME_HOME = runtimeHome;
  delete process.env.CAIRNLY_DATA_DIR;
  delete process.env.CAIRNLY_LOG_DIR;
  delete process.env.CAIRNLY_RUNTIME_LOG_DIR;
  delete process.env.CAIRNLY_RUNTIME_INSTANCE_DIR;
  delete process.env.CAIRNLY_RUNTIME_LOG_ID;
  delete process.env.CAIRNLY_RUNTIME_PLATFORM_KEY;
  delete process.env.CAIRNLY_RUNTIME_CONFIG;
}

function restoreRuntimeEnv(previous: RuntimeEnvSnapshot): void {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function writeExecutable(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf-8');
  chmodSync(path, 0o755);
}
