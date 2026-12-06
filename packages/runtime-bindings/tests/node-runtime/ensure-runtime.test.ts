import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ensurePackagedRuntimeBinaryResourceRoot,
  resolveRuntimeBinary,
  runtimeInstallRoot,
  runtimePlatformKey,
  ensureRuntime,
  setupLogPathForRuntimeInstance,
  type RuntimeCliAdapter,
  type RuntimeCliStatus,
  type RuntimeEnsureEvent,
} from '../../src/entrypoints/node.js';
import type { InstallManagedToolchainOptions, ToolchainInstallProgress, ToolchainInstallResult } from '../../src/node-runtime/toolchain/index.js';

const BASE_OPTIONS = {
  clientName: 'desktop',
  clientVersion: '1.2.3',
  requiredRuntimeVersion: '1.2.3',
  lazyDependencies: true,
} as const;
const RUNTIME_BINDINGS_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

type EnvSnapshot = Partial<Record<'CAIRNLY_HOME' | 'CAIRNLY_RUNTIME_HOME' | 'CAIRNLY_LOG_DIR' | 'CAIRNLY_RUNTIME_LOG_DIR' | 'CAIRNLY_RUNTIME_URL', string>>;

function captureEnv(): EnvSnapshot {
  return {
    CAIRNLY_HOME: process.env.CAIRNLY_HOME,
    CAIRNLY_RUNTIME_HOME: process.env.CAIRNLY_RUNTIME_HOME,
    CAIRNLY_LOG_DIR: process.env.CAIRNLY_LOG_DIR,
    CAIRNLY_RUNTIME_LOG_DIR: process.env.CAIRNLY_RUNTIME_LOG_DIR,
    CAIRNLY_RUNTIME_URL: process.env.CAIRNLY_RUNTIME_URL,
  };
}

function restoreEnv(snapshot: EnvSnapshot): void {
  for (const key of Object.keys(snapshot) as Array<keyof EnvSnapshot>) {
    const value = snapshot[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function setCairnlyHome(root: string): void {
  process.env.CAIRNLY_HOME = root;
  delete process.env.CAIRNLY_RUNTIME_HOME;
  delete process.env.CAIRNLY_LOG_DIR;
  delete process.env.CAIRNLY_RUNTIME_LOG_DIR;
  delete process.env.CAIRNLY_RUNTIME_URL;
}

function status(overrides: Partial<RuntimeCliStatus> = {}): RuntimeCliStatus {
  return {
    running: false,
    healthy: false,
    pid: null,
    port: null,
    lockPath: null,
    version: BASE_OPTIONS.requiredRuntimeVersion,
    authToken: null,
    ...overrides,
  };
}

function adapter(
  initialStatus: RuntimeCliStatus = status(),
  hooks: {
    warmRuntime?: () => Promise<void> | void;
    ensureReady?: () => Promise<void> | void;
    invoke?: (args: string[], options?: { timeoutMs?: number }) => Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }> | { status: number | null; stdout: string; stderr: string; error?: Error };
    offlineRuntimeBundle?: boolean;
  } = {},
) {
  const calls = { status: 0, ensureReady: 0, warmRuntime: 0, invoke: 0 };
  const runtimeCli: RuntimeCliAdapter = {
    async status() {
      calls.status += 1;
      return initialStatus;
    },
    async warmRuntime() {
      calls.warmRuntime += 1;
      await hooks.warmRuntime?.();
    },
    async ensureReady() {
      calls.ensureReady += 1;
      await hooks.ensureReady?.();
      return 'http://127.0.0.1:43123';
    },
    async freshInstallAndStart() {
      calls.ensureReady += 1;
      return 'http://127.0.0.1:43123';
    },
    async restart() {
      return 'http://127.0.0.1:43123';
    },
    async stop() {},
    async invoke(args, options) {
      calls.invoke += 1;
      return await hooks.invoke?.(args, options) ?? { status: 0, stdout: '', stderr: '' };
    },
    authToken() {
      return 'token-from-adapter';
    },
    commandInfo() {
      return {
        mode: 'packaged',
        command: 'runtime',
        argsPrefix: [],
        offlineRuntimeBundle: hooks.offlineRuntimeBundle,
      };
    },
  };
  return { runtimeCli, calls };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('bundled prereqs lock matches release prereqs lock', () => {
  const bundled = JSON.parse(readFileSync(join(RUNTIME_BINDINGS_ROOT, 'prereqs.lock.json'), 'utf-8')) as unknown;
  const release = JSON.parse(readFileSync(join(RUNTIME_BINDINGS_ROOT, '..', '..', 'release', 'prereqs.lock.json'), 'utf-8')) as unknown;
  assert.deepEqual(bundled, release);
});

test('ensureRuntime uses bundled prereqs lock when client does not provide one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-bundled-lock-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const { runtimeCli } = adapter();
    let seenUvVersion: string | null = null;
    const backgroundSettled = deferred<ToolchainInstallResult>();

    const result = await ensureRuntime({
      ...BASE_OPTIONS,
      prereqs: {
        mode: 'required',
        artifactBaseUrl: 'https://example.test',
        tools: ['uv'],
      },
      runtimeCliAdapter: runtimeCli,
      testHooks: {
        async installManagedToolchain(options: InstallManagedToolchainOptions) {
          seenUvVersion = options.lock?.uv?.version ?? null;
          return { installed: ['uv'], unchanged: [] };
        },
        onManagedPrereqsBackgroundSettled: backgroundSettled.resolve,
        onManagedPrereqsBackgroundFailed: backgroundSettled.reject,
      },
    });
    await backgroundSettled.promise;

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.equal(seenUvVersion, '0.11.11');
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime logs prereq phase transitions without byte tick spam', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-log-throttle-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const { runtimeCli } = adapter();
    const backgroundSettled = deferred<ToolchainInstallResult>();

    await ensureRuntime({
      ...BASE_OPTIONS,
      prereqs: {
        mode: 'required',
        artifactBaseUrl: 'https://example.test',
        lock: { uv: { version: '0.11.11' } },
        tools: ['uv'],
      },
      runtimeCliAdapter: runtimeCli,
      testHooks: {
        async installManagedToolchain(options: InstallManagedToolchainOptions) {
          for (const [status, bytes] of [
            ['downloading', 0],
            ['downloading', 4],
            ['downloading', 8],
            ['extracting', 10],
            ['publishing', 10],
            ['done', 10],
          ] as const) {
            options.onProgress?.({
              tools: [{
                name: 'uv',
                version: '0.11.11',
                status,
                bytes,
                total: 10,
                bytesPerSecond: 100,
                elapsedMs: 50,
                url: 'https://example.test/uv.tar.gz',
              }],
              overall: { bytes, total: 10, fraction: bytes / 10 },
            });
          }
          return { installed: ['uv'], unchanged: [] };
        },
        onManagedPrereqsBackgroundSettled: backgroundSettled.resolve,
        onManagedPrereqsBackgroundFailed: backgroundSettled.reject,
      },
    });
    await backgroundSettled.promise;

    const entries = readFileSync(setupLogPathForRuntimeInstance(BASE_OPTIONS), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { detail?: RuntimeEnsureEvent });
    const prereqPhases = entries
      .map((entry) => entry.detail)
      .filter((event): event is RuntimeEnsureEvent & { stage: 'prereq' } => event?.stage === 'prereq' && event.tool === 'uv')
      .map((event) => event.phase);
    assert.deepEqual(prereqPhases, ['queued', 'downloading', 'extracting', 'publishing', 'done']);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime runs stale cleanup before prereqs and forwards concurrency', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-order-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const runtimeHome = runtimeInstallRoot();
    mkdirSync(runtimeHome, { recursive: true });
    writeFileSync(join(runtimeHome, 'garbage'), 'stale');
    const events: RuntimeEnsureEvent[] = [];
    const { runtimeCli } = adapter();
    let seenConcurrency = 0;
    const backgroundSettled = deferred<ToolchainInstallResult>();
    const progress: ToolchainInstallProgress = {
      tools: [{
        name: 'uv',
        version: '0.11.11',
        status: 'downloading',
        bytes: 5,
        total: 10,
        bytesPerSecond: 100,
        elapsedMs: 50,
        url: 'https://example.test/uv.tar.gz',
      }],
      overall: { bytes: 5, total: 10, fraction: 0.5 },
    };

    const result = await ensureRuntime({
      ...BASE_OPTIONS,
      prereqs: {
        mode: 'required',
        staleCleanup: true,
        artifactBaseUrl: 'https://example.test',
        lock: {
          uv: { version: '0.11.11' },
          python: { version: '3.13.0' },
        },
        tools: ['uv', 'python'],
        maxConcurrentDownloads: 2,
      },
      runtimeCliAdapter: runtimeCli,
      onEvent: (event) => events.push(event),
      testHooks: {
        async installManagedToolchain(options: InstallManagedToolchainOptions) {
          seenConcurrency = options.maxConcurrentDownloads ?? 0;
          options.onProgress?.(progress);
          return { installed: ['uv'], unchanged: ['python'] };
        },
        onManagedPrereqsBackgroundSettled: backgroundSettled.resolve,
        onManagedPrereqsBackgroundFailed: backgroundSettled.reject,
      },
    });
    const prereqs = await backgroundSettled.promise;

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.deepEqual(prereqs, { installed: ['uv'], unchanged: ['python'] });
    assert.equal(seenConcurrency, 2);
    assert.equal(existsSync(join(runtimeHome, 'garbage')), false);
    const sequence = events.map((event) => event.stage === 'prereq' ? `${event.stage}:${event.phase}:${event.tool}` : `${event.stage}:${event.phase}`);
    assert.ok(sequence.includes('stale_cleanup:done'), 'cleanup publishes its completion');
    assert.ok(sequence.includes('prereq:queued:uv'), 'prerequisites are queued');
    assert.ok(sequence.includes('runtime:bootstrapping'), 'runtime startup is observed');
    assert.ok(sequence.indexOf('stale_cleanup:done') < sequence.indexOf('prereq:queued:uv'));
    assert.ok(sequence.indexOf('stale_cleanup:done') < sequence.indexOf('runtime:bootstrapping'));
    const setupLog = setupLogPathForRuntimeInstance(BASE_OPTIONS);
    assert.equal(existsSync(setupLog), true);
    assert.match(readFileSync(setupLog, 'utf-8'), /"runtime\.setup\.progress"/);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime returns runtime readiness while prereqs continue in the background', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-parallel-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const order: string[] = [];
    let runtimeStarted!: () => void;
    const runtimeStartedPromise = new Promise<void>((resolve) => { runtimeStarted = resolve; });
    const prereqsStarted = deferred();
    const prereqsCanFinish = deferred();
    const backgroundSettled = deferred<ToolchainInstallResult>();
    const { runtimeCli, calls } = adapter(status(), {
      ensureReady() {
        order.push('ensure:start');
        runtimeStarted();
      },
    });

    const resultPromise = ensureRuntime({
      ...BASE_OPTIONS,
      prereqs: {
        mode: 'required',
        artifactBaseUrl: 'https://example.test',
        lock: { uv: { version: '0.11.11' } },
        tools: ['uv'],
      },
      runtimeCliAdapter: runtimeCli,
      testHooks: {
        async installManagedToolchain() {
          order.push('prereqs:start');
          prereqsStarted.resolve();
          await runtimeStartedPromise;
          await prereqsCanFinish.promise;
          order.push('prereqs:done');
          return { installed: ['uv'], unchanged: [] };
        },
        onManagedPrereqsBackgroundSettled: backgroundSettled.resolve,
        onManagedPrereqsBackgroundFailed: backgroundSettled.reject,
      },
    });

    await prereqsStarted.promise;
    const result = await resultPromise;

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.equal(calls.warmRuntime, 0);
    assert.equal(calls.ensureReady, 1);
    assert.ok(order.indexOf('ensure:start') !== -1);
    assert.ok(order.indexOf('prereqs:start') !== -1);
    assert.equal(order.includes('prereqs:done'), false);

    prereqsCanFinish.resolve();
    assert.deepEqual(await backgroundSettled.promise, { installed: ['uv'], unchanged: [] });
    assert.ok(order.indexOf('ensure:start') < order.indexOf('prereqs:done'));
    assert.ok(order.indexOf('prereqs:start') < order.indexOf('prereqs:done'));
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime lazy mode reaches ready before lazy dependency installs finish', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-lazy-background-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const lazyStarted = deferred<void>();
    const lazyCanFinish = deferred<void>();
    const lazySettled = deferred<void>();
    const settledGroups: string[] = [];
    let invokeCount = 0;
    const { runtimeCli, calls } = adapter(status(), {
      async invoke(args) {
        assert.deepEqual(args.slice(0, 4), ['self', 'pip', 'install', '-r']);
        invokeCount += 1;
        if (invokeCount === 1) lazyStarted.resolve();
        await lazyCanFinish.promise;
        return { status: 0, stdout: '', stderr: '' };
      },
    });

    const result = await ensureRuntime({
      ...BASE_OPTIONS,
      prereqs: { mode: 'disabled' },
      runtimeCliAdapter: runtimeCli,
      testHooks: {
        onLazyDependencyBackgroundSettled(group) {
          settledGroups.push(group);
          if (settledGroups.length === 1) lazySettled.resolve();
        },
        onLazyDependencyBackgroundFailed(group, error) {
          lazySettled.reject(new Error(`${group}: ${error instanceof Error ? error.message : String(error)}`));
        },
      },
    });

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.equal(calls.ensureReady, 1);
    assert.equal(settledGroups.length, 0);

    await lazyStarted.promise;
    lazyCanFinish.resolve();
    await lazySettled.promise;
    assert.deepEqual(new Set(settledGroups), new Set(['document-tools']));
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime keeps every optional lazy install online for an offline baseline image', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-offline-image-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const lazySettled = deferred<void>();
    const settledGroups: string[] = [];
    const constraintsPaths: string[] = [];
    const { runtimeCli, calls } = adapter(status(), {
      offlineRuntimeBundle: true,
      invoke(args) {
        assert.deepEqual(args.slice(0, 4), ['self', 'pip', 'install', '-r']);
        constraintsPaths.push(String(args[4]));
        return { status: 0, stdout: '', stderr: '' };
      },
    });

    const result = await ensureRuntime({
      ...BASE_OPTIONS,
      prereqs: { mode: 'disabled' },
      runtimeCliAdapter: runtimeCli,
      testHooks: {
        onLazyDependencyBackgroundSettled(group) {
          settledGroups.push(group);
          if (settledGroups.length === 1) lazySettled.resolve();
        },
        onLazyDependencyBackgroundFailed(group, error) {
          lazySettled.reject(new Error(`${group}: ${error instanceof Error ? error.message : String(error)}`));
        },
      },
    });

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.equal(calls.ensureReady, 1);
    await lazySettled.promise;
    assert.equal(calls.invoke, 1);
    assert.deepEqual(new Set(settledGroups), new Set(['document-tools']));
    assert.equal(constraintsPaths.some((path) => path.includes('lazy-document-tools')), true);
    // safe-shell is bundled in the image; nothing installs it lazily.
    assert.equal(constraintsPaths.some((path) => path.includes('lazy-safe-shell')), false);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime full dependency mode blocks until lazy dependency groups are installed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-lazy-full-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const lazyStarted = deferred<void>();
    const lazyCanFinish = deferred<void>();
    const order: string[] = [];
    let invokeCount = 0;
    const { runtimeCli, calls } = adapter(status(), {
      warmRuntime() {
        order.push('warm');
      },
      ensureReady() {
        order.push('ready');
      },
      async invoke(args) {
        assert.deepEqual(args.slice(0, 4), ['self', 'pip', 'install', '-r']);
        order.push(`lazy:${String(args[4])}`);
        invokeCount += 1;
        if (invokeCount === 1) lazyStarted.resolve();
        await lazyCanFinish.promise;
        return { status: 0, stdout: '', stderr: '' };
      },
    });

    const resultPromise = ensureRuntime({
      ...BASE_OPTIONS,
      lazyDependencies: false,
      prereqs: { mode: 'disabled' },
      runtimeCliAdapter: runtimeCli,
    });

    await lazyStarted.promise;
    assert.equal(calls.ensureReady, 0);
    assert.equal(order[0], 'warm');
    assert.equal(order.some((entry) => entry === 'ready'), false);
    lazyCanFinish.resolve();
    const result = await resultPromise;

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.equal(calls.warmRuntime, 1);
    assert.equal(calls.invoke, 1);
    assert.equal(calls.ensureReady, 1);
    assert.equal(order[order.length - 1], 'ready');
    assert.equal(order.some((entry) => entry.includes('runtime-constraints-lazy-document-tools.txt')), true);
    assert.equal(order.some((entry) => entry.includes('runtime-constraints-lazy-safe-shell.txt')), false);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime starts background prereqs on the healthy runtime hot path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-hot-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const runtimeHome = runtimeInstallRoot();
    mkdirSync(runtimeHome, { recursive: true });
    writeFileSync(join(runtimeHome, 'garbage'), 'left-alone');
    const events: RuntimeEnsureEvent[] = [];
    const { runtimeCli, calls } = adapter(status({
      running: true,
      healthy: true,
      pid: 123,
      port: 43123,
      version: BASE_OPTIONS.requiredRuntimeVersion,
      authToken: 'hot-token',
    }));
    let installCalled = false;
    const backgroundSettled = deferred<ToolchainInstallResult>();

    const result = await ensureRuntime({
      ...BASE_OPTIONS,
      prereqs: {
        mode: 'required',
        staleCleanup: true,
        artifactBaseUrl: 'https://example.test',
        lock: { uv: { version: '0.11.11' } },
        tools: ['uv'],
      },
      runtimeCliAdapter: runtimeCli,
      onEvent: (event) => events.push(event),
      testHooks: {
        async installManagedToolchain() {
          installCalled = true;
          return { installed: ['uv'], unchanged: [] };
        },
        onManagedPrereqsBackgroundSettled: backgroundSettled.resolve,
        onManagedPrereqsBackgroundFailed: backgroundSettled.reject,
      },
    });
    const prereqs = await backgroundSettled.promise;

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.deepEqual(prereqs, { installed: ['uv'], unchanged: [] });
    assert.equal(installCalled, true);
    assert.equal(calls.ensureReady, 1);
    assert.equal(existsSync(join(runtimeHome, 'garbage')), true);
    assert.equal(events.some((event) => event.stage === 'stale_cleanup'), false);
    assert.equal(events.some((event) => event.stage === 'prereq'), true);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime defaults prereqs off for an attached runtime URL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-attached-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    process.env.CAIRNLY_RUNTIME_URL = 'http://127.0.0.1:6123';
    const events: RuntimeEnsureEvent[] = [];
    const { runtimeCli, calls } = adapter(status({
      running: true,
      healthy: true,
      pid: process.pid,
      port: 6123,
      lockPath: join(root, 'runtime.lock'),
      version: BASE_OPTIONS.requiredRuntimeVersion,
      authToken: 'attached-token',
    }));
    let installCalled = false;

    const result = await ensureRuntime({
      ...BASE_OPTIONS,
      runtimeCliAdapter: runtimeCli,
      onEvent: (event) => events.push(event),
      testHooks: {
        async installManagedToolchain() {
          installCalled = true;
          return { installed: ['uv'], unchanged: [] };
        },
      },
    });

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.equal(installCalled, false);
    assert.equal(calls.ensureReady, 1);
    assert.equal(events.some((event) => event.stage === 'prereq' || event.stage === 'stale_cleanup'), false);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime keeps retrying background prereqs until they succeed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-fail-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const events: RuntimeEnsureEvent[] = [];
    const { runtimeCli, calls } = adapter();
    const backgroundSettled = deferred<ToolchainInstallResult>();
    let attempts = 0;

    const result = await ensureRuntime({
      ...BASE_OPTIONS,
      prereqs: {
        mode: 'required',
        artifactBaseUrl: 'https://example.test',
        lock: { uv: { version: '0.11.11' } },
        tools: ['uv'],
        retry: { delaysMs: [0], jitterRatio: 0 },
      },
      runtimeCliAdapter: runtimeCli,
      onEvent: (event) => events.push(event),
      testHooks: {
        async installManagedToolchain(options: InstallManagedToolchainOptions) {
          attempts += 1;
          if (attempts === 1) {
            options.onProgress?.({
              tools: [{
                name: 'uv',
                version: '0.11.11',
                status: 'failed',
                bytes: 0,
                total: 0,
                bytesPerSecond: 0,
                elapsedMs: 0,
                url: null,
                error: { message: 'download failed', class: 'network' },
              }],
              overall: { bytes: 0, total: 0, fraction: 0 },
            });
            throw new Error('download failed');
          }
          options.onProgress?.({
            tools: [{
              name: 'uv',
              version: '0.11.11',
              status: 'done',
              bytes: 10,
              total: 10,
              bytesPerSecond: 100,
              elapsedMs: 10,
              url: 'https://example.test/uv.tar.gz',
            }],
            overall: { bytes: 10, total: 10, fraction: 1 },
          });
          return { installed: ['uv'], unchanged: [] };
        },
        onManagedPrereqsBackgroundSettled: backgroundSettled.resolve,
        onManagedPrereqsBackgroundFailed: backgroundSettled.reject,
      },
    });
    const prereqs = await backgroundSettled.promise;

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.deepEqual(prereqs, { installed: ['uv'], unchanged: [] });
    assert.equal(attempts, 2);
    assert.equal(calls.ensureReady, 1);
    assert.equal(events.some((event) => event.stage === 'prereq' && event.phase === 'failed'), true);
    assert.equal(events.some((event) => event.stage === 'prereq' && event.phase === 'done'), true);
    assert.equal(events.some((event) => event.stage === 'runtime' && event.phase === 'failed'), false);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime prereqs disabled still starts runtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-disabled-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const { runtimeCli, calls } = adapter();
    const result = await ensureRuntime({
      ...BASE_OPTIONS,
      prereqs: { mode: 'disabled' },
      runtimeCliAdapter: runtimeCli,
    });

    assert.equal(result.runtimeUrl, 'http://127.0.0.1:43123');
    assert.deepEqual(result.prereqs, { installed: [], unchanged: [] });
    assert.equal(calls.ensureReady, 1);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntime packaged-required missing runtime fails closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-packaged-missing-'));
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-ensure-runtime-empty-package-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    await assert.rejects(
      () => ensureRuntime({
        ...BASE_OPTIONS,
        packagedRuntimeRequired: true,
        runtimeBinaryPackageRoot: packageRoot,
        runtimeBinaryResourceRoot: null,
        prereqs: { mode: 'disabled' },
      }),
      /Reinstall Cairnly Desktop to restore the packaged runtime/,
    );
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('ensurePackagedRuntimeBinaryResourceRoot downloads the manifest-only binary from its public URL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-rt-bin-dl-home-'));
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-rt-bin-dl-pkg-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const bytes = Buffer.from('downloaded-runtime-binary');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const hostKey = runtimePlatformKey();
    const entryPath = `${hostKey}/cairnly-local-runtime`;
    mkdirSync(join(packageRoot, 'runtime-bin'), { recursive: true });
    writeFileSync(join(packageRoot, 'runtime-bin', 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      runtimeVersion: '1.2.3',
      platforms: {
        [hostKey]: { path: entryPath, url: 'https://vault.example/cairnly-local-runtime', sha256, size: bytes.length },
      },
    }));
    let fetched = '';
    const fetchImpl = (async (url: string) => {
      fetched = String(url);
      return new Response(bytes, { status: 200 });
    }) as unknown as typeof fetch;

    const cacheRoot = await ensurePackagedRuntimeBinaryResourceRoot({
      ...BASE_OPTIONS,
      packagedRuntimeRequired: true,
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
      fetchImpl,
    });

    assert.equal(fetched, 'https://vault.example/cairnly-local-runtime');
    assert.ok(cacheRoot, 'expected a staged cache root');
    const staged = join(cacheRoot as string, 'runtime-bin', entryPath);
    assert.equal(existsSync(staged), true);
    assert.deepEqual(readFileSync(staged), bytes);
    // The binary now resolves via the staged cache used as a resource root.
    assert.equal(resolveRuntimeBinary({ resourceRoot: cacheRoot, packageRoot, env: {} }).exists, true);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('ensurePackagedRuntimeBinaryResourceRoot follows and mirrors the canonical manifest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-rt-bin-canonical-home-'));
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-rt-bin-canonical-pkg-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    const bytes = Buffer.from('canonical-runtime-binary');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const hostKey = runtimePlatformKey();
    const entryPath = `${hostKey}/cairnly-local-runtime`;
    const manifestUrl = 'https://vault.example/cairnly/1.2.3/runtime-bin/manifest.json';
    const binaryUrl = `https://vault.example/cairnly/1.2.3/runtime-bin/${entryPath}`;
    mkdirSync(join(packageRoot, 'runtime-bin'), { recursive: true });
    writeFileSync(join(packageRoot, 'runtime-bin', 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      channel: 'latest',
      runtimeVersion: '1.2.3',
      packageVersion: '1.2.3',
      artifactManifest: manifestUrl,
      platforms: {},
    }));
    const canonicalManifest = {
      schemaVersion: 1,
      channel: 'latest',
      runtimeVersion: '1.2.3',
      packageVersion: '1.2.3',
      artifactManifest: manifestUrl,
      platforms: {
        [hostKey]: { path: entryPath, url: binaryUrl, sha256, size: bytes.length },
      },
    };
    const fetched: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      fetched.push(url);
      if (url === manifestUrl) return Response.json(canonicalManifest);
      if (url === binaryUrl) return new Response(bytes, { status: 200 });
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const cacheRoot = await ensurePackagedRuntimeBinaryResourceRoot({
      ...BASE_OPTIONS,
      packagedRuntimeRequired: true,
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
      fetchImpl,
    });

    assert.deepEqual(fetched, [manifestUrl, binaryUrl]);
    assert.ok(cacheRoot, 'expected a staged cache root');
    const staged = join(cacheRoot as string, 'runtime-bin', entryPath);
    assert.deepEqual(readFileSync(staged), bytes);
    const mirroredManifest = JSON.parse(
      readFileSync(join(cacheRoot as string, 'runtime-bin', 'manifest.json'), 'utf8'),
    ) as typeof canonicalManifest;
    assert.deepEqual(mirroredManifest, canonicalManifest);
    assert.equal(resolveRuntimeBinary({ resourceRoot: cacheRoot, packageRoot, env: {} }).exists, true);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('ensurePackagedRuntimeBinaryResourceRoot is a no-op when the manifest has no download URL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-rt-bin-nourl-home-'));
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-rt-bin-nourl-pkg-'));
  const previous = captureEnv();
  try {
    setCairnlyHome(root);
    let fetched = false;
    const fetchImpl = (async () => {
      fetched = true;
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const cacheRoot = await ensurePackagedRuntimeBinaryResourceRoot({
      ...BASE_OPTIONS,
      packagedRuntimeRequired: true,
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
      fetchImpl,
    });
    assert.equal(cacheRoot, null);
    assert.equal(fetched, false);
  } finally {
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('ensurePackagedRuntimeBinaryResourceRoot is a no-op when the flow is not packaged', async () => {
  const cacheRoot = await ensurePackagedRuntimeBinaryResourceRoot({
    ...BASE_OPTIONS,
    packagedRuntimeRequired: false,
  });
  assert.equal(cacheRoot, null);
});
