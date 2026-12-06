/**
 * Thin process adapter for Runtime CLI lifecycle commands.
 * Python owns discovery, identity, storage ownership, start/stop and readiness.
 * Callers only prepare the executable, invoke it asynchronously, and use its
 * structured endpoint or error. Explicit attached runtimes remain external.
 */

import { setTimeout as delay } from 'node:timers/promises';

import { RuntimeReadyError } from '../runtime-api/runtime.js';
import {
  PACKAGED_RUNTIME_SETUP_TIMEOUT_MS,
  warmPackagedRuntimeAssets,
  type PackagedRuntimeWarmEvent,
} from './lifecycle/packaged-runtime.js';
import {
  runRuntimeCommandAsync,
  type RuntimeCommandSpec,
} from './lifecycle/process-launcher.js';
import {
  fetchRuntimeHealth,
  RUNTIME_HEALTH_TIMEOUT_MS,
  RUNTIME_READY_TIMEOUT_MS,
  waitForHealth,
  waitForReady,
} from './lifecycle/readiness.js';
import { RuntimeLifecycleQueue } from './lifecycle/supervisor.js';
import { RuntimeStatusMonitor } from './lifecycle/status-monitor.js';
import { runtimeMinimalConstraintsFile } from './lifecycle/runtime-constraints.js';
import { resolveRuntimeBinary } from './runtime-binary.js';
import type { RuntimeBootstrapEvent, RuntimeBootstrapPhase } from './runtime-bootstrap.js';
import { variant } from './variant.js';

const DEFAULT_RUNTIME_COMMAND = 'cairnly-local-runtime';
const DEFAULT_UV_INDEX_STRATEGY = 'first-index';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type RuntimeRepairReason = 'missing' | 'broken' | 'version_mismatch' | 'fresh_install';

export type RuntimeBootstrapOptions = {
  /** True when running from source (uses `uv run python -m local_runtime`). */
  devSourceRun?: boolean;
  /** Path to local-runtime source dir (required when devSourceRun=true). */
  repoRuntimeDir?: string;
  /** Scope runtime data directory to this user ID (for shared OS accounts). */
  scopeUserId?: string;
  /**
   * Absolute path to the runtime entry point (e.g. the venv's
   * `bin/cairnly-local-runtime`). When set, this wins over PATH lookup and
   * devSourceRun. Used by the packaged desktop app after first-run setup.
   */
  runtimeBinary?: string;
  /**
   * Package root to inspect for a bundled runtime binary. Defaults to the
   * installed cairnly-runtime-bindings package root.
   */
  runtimeBinaryPackageRoot?: string;
  /**
   * Electron resources root to inspect for an unpacked runtime binary.
   * Defaults to process.resourcesPath when available.
   */
  runtimeBinaryResourceRoot?: string | null;
  /** Explicit env for runtime binary discovery and runtime process launches. */
  runtimeBinaryEnv?: NodeJS.ProcessEnv;
  /** True when the packaged launcher contains its complete baseline runtime image. */
  offlineRuntimeBundle?: boolean;
  /** Dependency groups already present in the packaged runtime image. */
  bundledDependencyGroups?: string[];
  /** Explicit reinstall callback, used only by freshInstallAndStart(). */
  repairRuntime?: (reason: RuntimeRepairReason) => Promise<void> | void;
  /** Cheap metadata cleanup/preflight run before accepting an existing daemon. */
  prepareRuntimeMetadata?: () => Promise<void> | void;
  /**
   * Optional pre-start hook for lightweight packaged-runtime maintenance,
   * such as refreshing install metadata. Return true when an already-running
   * daemon must restart to pick up the refreshed files.
   */
  prepareRuntime?: () => Promise<boolean> | boolean;
  /**
   * Optional synchronous hook for ensuring the configured runtimeBinary exists
   * before any packaged CLI command runs. This is intentionally separate from
   * prepareRuntime(): status/stop/invoke can run before ensureReady(), and they
   * must not depend on the full startup prepare path having completed.
   */
  prepareRuntimeBinary?: () => void;
  /**
   * Exact runtime version required by the client. When the launcher exists but
   * points at an older healthy daemon, the CLI safely replaces that daemon.
   * The CLI rejects a launcher that does not match this version.
   */
  expectedRuntimeVersion?: string;
  /**
   * Exact runtime variant expected by the client. Packaged clients use this to
   * reject an already-running daemon whose bundled variant metadata is stale.
   */
  expectedRuntimeVariant?: string;
  /** Called when the bootstrap process transitions to a new phase. */
  onProgress?: (phase: 'installing' | 'starting' | 'ready') => void;
  /** Called with detailed runtime bootstrap events for logging and UI copy. */
  onBootstrapEvent?: (event: RuntimeBootstrapEvent) => void;
  /** Optional fetch implementation for health/readiness probes. */
  fetchImpl?: typeof fetch;
};

export type RuntimeCliStatus = {
  storageOwnerId?: string;
  sharedRuntime?: boolean;
  storageConflict?: boolean;
  running: boolean;
  pid: number | null;
  port: number | null;
  lockPath: string | null;
  version: string | null;
  variant?: string | null;
  authToken: string | null;
  healthy: boolean;
  ready?: boolean;
  readyError?: { error: string; message: string; details?: unknown; request_id?: string };
  gatewayReachable?: boolean | null;
  connectivity?: unknown;
};

export type RuntimeCliCommandInfo = {
  mode: 'dev-source' | 'packaged';
  command: string;
  argsPrefix: string[];
  cwd?: string;
  scopeUserId?: string;
  offlineRuntimeBundle?: boolean;
  bundledDependencyGroups?: string[];
};

export type RuntimeCliInvokeResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

export type RuntimeCliAdapter = {
  /** Query fresh daemon status through a persistent CLI monitor. */
  status(): Promise<RuntimeCliStatus>;
  /** Release the read-only monitor without stopping the daemon. */
  closeStatusMonitor?(): void;
  /** Cancel connection waiting without stopping a user daemon. */
  cancelStartup?(): void;
  /** Ensure daemon is running and healthy. Returns the runtime URL. */
  ensureReady(): Promise<string>;
  /** Warm packaged runtime assets without starting the daemon. No-op for non-packaged adapters. */
  warmRuntime?(): Promise<void>;
  /** Stop any owned daemon, force-repair/install the runtime when configured, then start fresh. */
  freshInstallAndStart(): Promise<string>;
  /** Force-restart the daemon. Returns the runtime URL. */
  restart(): Promise<string>;
  /** Stop the daemon. */
  stop(): Promise<void>;
  /** Run an arbitrary daemon CLI command. */
  invoke(args: string[], options?: { timeoutMs?: number }): Promise<RuntimeCliInvokeResult>;
  /** Bearer token adopted by the last successful ensure/restart. */
  authToken(): string | null;
  /** The resolved command spec (useful for debugging). */
  commandInfo(): RuntimeCliCommandInfo;
};

export type RuntimeCliTestHooks = {
  startupPollIntervalMs?: number;
  onStatusMonitorSpawn?: (child: import('node:child_process').ChildProcessWithoutNullStreams) => void;
  runSync?: (
    command: string,
    args: string[],
    options: {
      cwd?: string;
      env: NodeJS.ProcessEnv;
      timeoutMs: number;
    },
  ) => RuntimeCliInvokeResult;
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

type CommandSpec = RuntimeCommandSpec & {
  mode: RuntimeCliCommandInfo['mode'];
};

function bootstrapCommandDetail(
  spec: CommandSpec,
  options: RuntimeBootstrapOptions,
): Record<string, unknown> {
  return {
    mode: spec.mode,
    command: spec.command,
    argsPrefix: spec.argsPrefix,
    cwd: spec.cwd,
    scopeUserId: options.scopeUserId,
    expectedRuntimeVersion: options.expectedRuntimeVersion,
  };
}

function trimmedCommandOutput(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const maxLength = 2_000;
  if (trimmed.length <= maxLength) return trimmed;
  const marker = '\n... [output truncated] ...\n';
  const headLength = 800;
  const tailLength = maxLength - headLength - marker.length;
  return `${trimmed.slice(0, headLength)}${marker}${trimmed.slice(-tailLength)}`;
}

function commandFailureDetail(result: RuntimeCliInvokeResult): Record<string, unknown> {
  return {
    status: result.status,
    stdout: trimmedCommandOutput(result.stdout),
    stderr: trimmedCommandOutput(result.stderr),
    error: result.error instanceof Error ? result.error.message : undefined,
  };
}

const PACKAGED_RUNTIME_ENV_BLOCKLIST = [
  'API_GATEWAY_URL',
  'DEV_MODE',
  'INTERNET_PROBE_URL',
  'REGISTRY_URL',
  'RUNTIME_API_GATEWAY_URL',
  'RUNTIME_INTERNET_PROBE_URL',
  'RUNTIME_REGISTRY_URL',
  'RUNTIME_SUPABASE_ANON_KEY',
  'RUNTIME_SUPABASE_URL',
  'RUNTIME_USER_TIMEZONE',
  'RUNTIME_WEB_CLIENT_BFF_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_URL',
  'USER_TIMEZONE',
  'WEB_CLIENT_BFF_URL',
  'CAIRNLY_MESH_SECRET',
  'CAIRNLY_RUNTIME_CONFIG',
  'CAIRNLY_USER_TIMEZONE',
  'CAIRNLY_VARIANT',
  'CAIRNLY_VARIANT_FILE',
];
const DEV_SOURCE_DEFAULT_CAIRNLY_MESH_SECRET = 'dev-mesh-secret-CHANGE-ME';

function runtimeProcessEnv(
  options: { packaged: boolean; devSourceRun?: boolean },
  explicitEnv: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Must be present before Python starts. Setting this inside the daemon is
    // too late on macOS because Objective-C fork safety is initialized at
    // process launch.
    OBJC_DISABLE_INITIALIZE_FORK_SAFETY: 'YES',
    PYTHONUNBUFFERED: '1',
  };
  if (options.packaged) {
    for (const key of PACKAGED_RUNTIME_ENV_BLOCKLIST) {
      delete env[key];
    }
  }
  if (options.devSourceRun) {
    if (!env.CAIRNLY_VARIANT && !env.CAIRNLY_VARIANT_FILE) {
      env.CAIRNLY_VARIANT = 'dev';
    }
    if (!env.CAIRNLY_MESH_SECRET) {
      env.CAIRNLY_MESH_SECRET = DEV_SOURCE_DEFAULT_CAIRNLY_MESH_SECRET;
    }
  }
  for (const [key, value] of Object.entries(explicitEnv)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

// Spawn env for the packaged runtime binary. Caller-supplied runtimeBinaryEnv
// (e.g. PYAPP_INSTALL_DIR_*) is applied after ambient cleanup, then immutable
// packaged config inputs are removed again. Only the wheel can select routing,
// integration credentials, and variant; per-launch machine metadata remains.
function packagedRuntimeEnv(options: RuntimeBootstrapOptions): NodeJS.ProcessEnv {
  const env = runtimeProcessEnv({ packaged: true }, options.runtimeBinaryEnv);
  for (const key of PACKAGED_RUNTIME_ENV_BLOCKLIST) {
    if (key !== 'RUNTIME_USER_TIMEZONE') delete env[key];
  }
  const constraintsFile = runtimeMinimalConstraintsFile();
  if (constraintsFile) {
    env.PIP_CONSTRAINT = constraintsFile;
    env.UV_CONSTRAINT = constraintsFile;
  }
  env.UV_INDEX_STRATEGY = env.UV_INDEX_STRATEGY || DEFAULT_UV_INDEX_STRATEGY;
  return env;
}

function resolveCommandSpec(options: RuntimeBootstrapOptions): CommandSpec {
  const runtimeCommand = variant.runtimeCommand || DEFAULT_RUNTIME_COMMAND;
  if (options.runtimeBinary) {
    const binary = resolveRuntimeBinary({
      runtimeBinary: options.runtimeBinary,
      command: runtimeCommand,
      packageRoot: options.runtimeBinaryPackageRoot,
      resourceRoot: options.runtimeBinaryResourceRoot,
      env: options.runtimeBinaryEnv,
    });
    return {
      mode: 'packaged',
      command: binary.path,
      argsPrefix: [],
      env: packagedRuntimeEnv(options),
      reload: false,
    };
  }
  if (options.devSourceRun) {
    const sourceVariant = process.env.CAIRNLY_VARIANT_FILE
      ? variant.variant
      : process.env.CAIRNLY_VARIANT || 'dev';
    const reload =
      sourceVariant === 'dev' && process.env.CAIRNLY_RUNTIME_NO_RELOAD !== '1';
    return {
      mode: 'dev-source',
      command: 'uv',
      argsPrefix: ['run', 'python', '-m', 'local_runtime'],
      cwd: options.repoRuntimeDir || process.cwd(),
      env: runtimeProcessEnv({ packaged: false, devSourceRun: true }, options.runtimeBinaryEnv),
      reload,
    };
  }
  const binary = resolveRuntimeBinary({
    command: runtimeCommand,
    packageRoot: options.runtimeBinaryPackageRoot,
    resourceRoot: options.runtimeBinaryResourceRoot,
    env: options.runtimeBinaryEnv,
  });
  if (binary.source !== 'package' || binary.exists) {
    return {
      mode: 'packaged',
      command: binary.path,
      argsPrefix: [],
      env: packagedRuntimeEnv(options),
      reload: false,
    };
  }
  return {
    mode: 'packaged',
    command: runtimeCommand,
    argsPrefix: [],
    env: packagedRuntimeEnv(options),
    reload: false,
  };
}

function runtimeUrlFromPort(port: number): string {
  return `http://127.0.0.1:${port}`;
}

function userIdArgs(scopeUserId?: string): string[] {
  if (!scopeUserId?.trim()) return [];
  return ['--user-id', scopeUserId.trim()];
}

function parseJsonObject(payload: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(payload);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Runtime CLI did not return a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

export function parseRuntimeStatusJson(payload: string): RuntimeCliStatus {
  const parsed = parseJsonObject(payload);
  return {
    ...(typeof parsed.storage_owner_id === 'string' ? { storageOwnerId: parsed.storage_owner_id } : {}),
    ...(typeof parsed.shared_runtime === 'boolean' ? { sharedRuntime: parsed.shared_runtime } : {}),
    ...(parsed.storage_conflict === true ? { storageConflict: true } : {}),
    ...(typeof parsed.ready === 'boolean' ? { ready: parsed.ready } : {}),
    ...(parsed.ready_error && typeof parsed.ready_error === 'object' ? { readyError: parsed.ready_error as RuntimeCliStatus['readyError'] } : {}),
    ...(typeof parsed.gateway_reachable === 'boolean' || parsed.gateway_reachable === null ? { gatewayReachable: parsed.gateway_reachable } : {}),
    ...(parsed.connectivity ? { connectivity: parsed.connectivity } : {}),
    running: parsed.running === true,
    pid: typeof parsed.pid === 'number' ? parsed.pid : null,
    port: typeof parsed.port === 'number' ? parsed.port : null,
    lockPath: typeof parsed.lock_path === 'string' ? parsed.lock_path : null,
    version: typeof parsed.version === 'string' ? parsed.version : null,
    variant: typeof parsed.variant === 'string' ? parsed.variant : null,
    authToken: typeof parsed.token === 'string' ? parsed.token : null,
    healthy: parsed.healthy === true,
  };
}

export function serializeRuntimeStatusJson(status: RuntimeCliStatus): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...(status.storageOwnerId ? { storage_owner_id: status.storageOwnerId } : {}),
    ...(status.sharedRuntime !== undefined ? { shared_runtime: status.sharedRuntime } : {}),
    ...(status.storageConflict !== undefined ? { storage_conflict: status.storageConflict } : {}),
    ...(status.ready !== undefined ? { ready: status.ready } : {}),
    ...(status.readyError ? { ready_error: status.readyError } : {}),
    ...(status.gatewayReachable !== undefined ? { gateway_reachable: status.gatewayReachable } : {}),
    ...(status.connectivity !== undefined ? { connectivity: status.connectivity } : {}),
    running: status.running,
    pid: status.pid,
    port: status.port,
    lock_path: status.lockPath,
    version: status.version,
    healthy: status.healthy,
  };
  if (status.variant) {
    payload.variant = status.variant;
  }
  if (status.authToken) {
    payload.token = status.authToken;
  }
  return payload;
}

export function resolveLocalRuntimeCliCommand(
  options: RuntimeBootstrapOptions = {},
): RuntimeCliCommandInfo {
  const spec = resolveCommandSpec(options);
  return {
    mode: spec.mode,
    command: spec.command,
    argsPrefix: [...spec.argsPrefix],
    cwd: spec.cwd,
    scopeUserId: options.scopeUserId,
    ...(options.offlineRuntimeBundle === undefined
      ? {}
      : { offlineRuntimeBundle: options.offlineRuntimeBundle }),
    ...(options.bundledDependencyGroups === undefined
      ? {}
      : { bundledDependencyGroups: [...options.bundledDependencyGroups] }),
  };
}

// ---------------------------------------------------------------------------
// Adapter factory
// ---------------------------------------------------------------------------

export function createLocalRuntimeCliAdapter(
  options: RuntimeBootstrapOptions = {},
  testHooks: RuntimeCliTestHooks = {},
): RuntimeCliAdapter {
  const spec = resolveCommandSpec(options);
  const uidArgs = userIdArgs(options.scopeUserId);
  const lifecycleQueue = new RuntimeLifecycleQueue<string>();
  let latestAuthToken: string | null = null;
  let warmPromise: Promise<void> | null = null;
  let startupAbort: AbortController | null = null;
  let observingStartup = false;
  let startupKind: 'ensure' | 'restart' | 'freshInstall' = 'ensure';
  let cancellationGeneration = 0;
  const startupMonitor = new RuntimeStatusMonitor(spec, [...uidArgs, '--startup'], {
    beforeRun: spec.mode === 'packaged' ? options.prepareRuntimeBinary : undefined,
  });
  const statusMonitor = new RuntimeStatusMonitor(spec, uidArgs, {
    beforeRun: spec.mode === 'packaged' ? options.prepareRuntimeBinary : undefined,
    onSpawn: testHooks.onStatusMonitorSpawn,
  });

  function emit(phase: RuntimeBootstrapPhase, message: string, detail: Record<string, unknown> = {}): void {
    options.onBootstrapEvent?.({ phase, message, detail: { ...bootstrapCommandDetail(spec, options), ...detail } });
  }

  async function runAsync(args: string[], timeoutMs = 30_000): Promise<RuntimeCliInvokeResult> {
    // Desktop publishes its MCP endpoint after constructing the shared adapter.
    // Refresh that host metadata without changing the selected launcher/scope.
    const env = { ...spec.env };
    for (const key of ['CAIRNLY_DESKTOP_MCP_URL', 'CAIRNLY_DESKTOP_MCP_TOKEN']) {
      if (options.runtimeBinaryEnv?.[key] !== undefined) continue;
      if (process.env[key] === undefined) delete env[key];
      else env[key] = process.env[key];
    }
    return await runRuntimeCommandAsync({ ...spec, env }, args, {
      timeoutMs,
      hooks: testHooks,
      beforeRun: spec.mode === 'packaged' ? options.prepareRuntimeBinary : undefined,
    });
  }

  function readResult(result: RuntimeCliInvokeResult): Record<string, unknown> {
    if (result.error) throw result.error;
    let payload: Record<string, unknown>;
    try {
      payload = parseJsonObject(result.stdout);
    } catch {
      // Broken launchers can echo credential-bearing protocol frames to either
      // stream. Never forward raw command output into renderer errors/logs.
      throw new Error(`Runtime CLI did not return a JSON result (exit status ${String(result.status)}).`);
    }
    if (result.status !== 0 || payload.ok === false) {
      throw new RuntimeReadyError(null, {
        code: typeof payload.error === 'string' ? payload.error : 'runtime_command_failed',
        message: typeof payload.message === 'string' ? payload.message : 'Runtime command failed.',
        request_id: typeof payload.request_id === 'string' ? payload.request_id : undefined,
        details: payload.details,
        retryable: typeof payload.retryable === 'boolean' ? payload.retryable : undefined,
      });
    }
    return payload;
  }

  function emitPackagedRuntimeWarmEvent(event: PackagedRuntimeWarmEvent): void {
    switch (event.type) {
      case 'warming':
        options.onProgress?.('installing');
        emit('warming_packaged_runtime', 'Warming packaged runtime', {
          timeoutMs: event.timeoutMs,
          installDir: event.installDir,
          installDirExists: event.installDirExists,
        });
        break;
      case 'restoring':
        emit('warming_packaged_runtime', 'Restoring packaged runtime install', {
          ...commandFailureDetail(event.result),
          installDir: event.installDir,
          timeoutMs: event.timeoutMs,
        });
        break;
      case 'retrying_after_restore':
        emit('warming_packaged_runtime', 'Retrying packaged runtime warm-up after restore', {
          installDir: event.installDir,
          timeoutMs: event.timeoutMs,
        });
        break;
      case 'restore_failed':
      case 'failed':
        emit('runtime_install_failed', 'Packaged runtime warm-up failed', {
          ...commandFailureDetail(event.result),
          timeoutMs: event.timeoutMs,
        });
        break;
      case 'ready':
        break;
    }
  }

  async function warmRuntime(): Promise<void> {
    if (spec.mode !== 'packaged') return;
    if (!warmPromise) {
      warmPromise = warmPackagedRuntimeAssets({
        env: spec.env,
        expectedRuntimeVersion: options.expectedRuntimeVersion,
        runVersionCommand: (timeoutMs) => runAsync(['--version'], timeoutMs),
        runRestoreCommand: (timeoutMs) => runAsync(['self', 'restore'], timeoutMs),
        onEvent: emitPackagedRuntimeWarmEvent,
      }).then(() => {}).catch((error) => { warmPromise = null; throw error; });
    }
    await warmPromise;
  }

  async function prepare(): Promise<boolean> {
    await options.prepareRuntimeMetadata?.();
    const changed = await options.prepareRuntime?.() ?? false;
    await warmRuntime();
    return changed;
  }

  function cancelStartup(): void {
    cancellationGeneration++;
    startupAbort?.abort();
    startupMonitor.close();
  }

  function emitStartup(payload: Record<string, unknown>): void {
    const startup = payload.startup as Record<string, unknown> | undefined;
    const phase = startup?.phase === 'waiting_for_process' ? 'waiting_for_process'
      : payload.healthy ? 'waiting_for_ready' : 'waiting_for_health';
    emit(phase, startup?.delayed
      ? "Taking longer than expected. We'll connect automatically."
      : 'Starting Cairnly. We’ll connect automatically when it’s ready.', {
      startup: { ...startup, delayed: startup?.delayed === true },
    });
  }

  function checkGeneration(generation: number): void {
    if (generation !== cancellationGeneration) throw new RuntimeReadyError(null, {
      code: 'runtime_start_cancelled', message: 'Connection waiting was cancelled.', retryable: true,
    });
  }

  async function ensure(restart = false, kind: typeof startupKind = restart ? 'restart' : 'ensure'): Promise<string> {
    startupKind = kind;
    const controller = new AbortController();
    startupAbort = controller;
    const checkCancelled = () => {
      if (controller.signal.aborted) throw new RuntimeReadyError(null, {
        code: 'runtime_start_cancelled', message: 'Connection waiting was cancelled.', retryable: true,
      });
    };
    try {
      options.onProgress?.('installing');
      const changed = await prepare();
      checkCancelled();
      const args = ['ensure', '--json', '--allow-pending', ...uidArgs];
      if (spec.reload) args.push('--reload');
      if (options.expectedRuntimeVersion) args.push('--expected-version', options.expectedRuntimeVersion);
      if (options.expectedRuntimeVariant) args.push('--expected-variant', options.expectedRuntimeVariant);
      options.onProgress?.('starting');
      emit('spawning_runtime', 'Asking Runtime CLI to ensure a ready daemon');
      // Replacement is a one-shot request. Continuation must never replay it.
      let payload = readResult(await runAsync(restart || changed ? [...args, '--restart'] : args,
        PACKAGED_RUNTIME_SETUP_TIMEOUT_MS + 30_000));
      checkCancelled();
      while (payload.pending === true) {
        observingStartup = true;
        emitStartup(payload);
        let observed: Record<string, unknown>;
        try {
          await delay(testHooks.startupPollIntervalMs ?? 1_000, undefined, { signal: controller.signal });
          observed = readResult(testHooks.runSync
            ? await runAsync(['status', '--json', '--startup', ...uidArgs])
            : { status: 0, stdout: await startupMonitor.request(), stderr: '' });
        } catch (error) {
          checkCancelled();
          // A broken observation channel is not evidence of daemon death.
          // The read-only monitor has its own bounded retries/backoff.
          if (error instanceof RuntimeReadyError) throw error;
          payload = { ...payload, startup: { ...(payload.startup as object), delayed: true } };
          continue;
        }
        checkCancelled();
        const failure = observed.ready_error as Record<string, unknown> | undefined;
        if (failure && failure.retryable !== true) {
          readResult({ status: 3, stdout: JSON.stringify(failure), stderr: '' });
        }
        // Status never adopts credentials. Ensure performs the final identity,
        // readiness and generation checks and returns endpoint + token together.
        payload = observed.ready === true
          ? readResult(await runAsync(args, PACKAGED_RUNTIME_SETUP_TIMEOUT_MS + 30_000))
          : { ...observed, pending: true };
        checkCancelled();
      }
      const status = parseRuntimeStatusJson(JSON.stringify(payload));
      if (payload.ready !== true || !status.running || typeof status.port !== 'number') {
        throw new Error('Runtime CLI returned an incomplete ready endpoint.');
      }
      latestAuthToken = status.authToken;
      const url = runtimeUrlFromPort(status.port);
      options.onProgress?.('ready');
      emit('runtime_ready', 'Runtime is ready', { runtimeUrl: url });
      return url;
    } finally {
      startupMonitor.close();
      observingStartup = false;
      if (startupAbort === controller) startupAbort = null;
    }
  }

  async function stop(): Promise<void> {
    statusMonitor.close();
    readResult(await runAsync(['stop', '--json', ...uidArgs], PACKAGED_RUNTIME_SETUP_TIMEOUT_MS + 30_000));
    latestAuthToken = null;
  }

  return {
    commandInfo: () => resolveLocalRuntimeCliCommand(options),
    authToken: () => latestAuthToken,
    closeStatusMonitor: () => statusMonitor.close(),
    cancelStartup,
    async status() {
      const payload = readResult(testHooks.runSync
        ? await runAsync(['status', '--json', ...uidArgs])
        : { status: 0, stdout: await statusMonitor.request(), stderr: '' });
      const status = parseRuntimeStatusJson(JSON.stringify(payload));
      // Observation cannot publish half a connection. The host adopts the
      // endpoint/token through ensure and installs both main and renderer auth.
      return status;
    },
    ensureReady: () => {
      const generation = cancellationGeneration;
      return lifecycleQueue.run('ensure', () => { checkGeneration(generation); return ensure(); });
    },
    restart: () => {
      if (observingStartup && startupKind === 'ensure') cancelStartup();
      const generation = cancellationGeneration;
      return lifecycleQueue.run('restart', () => { checkGeneration(generation); return ensure(true); });
    },
    freshInstallAndStart: () => {
      if (observingStartup && startupKind !== 'freshInstall') cancelStartup();
      const generation = cancellationGeneration;
      return lifecycleQueue.run('freshInstall', async () => {
        checkGeneration(generation);
        // CLI stop remains the authority before replacing launcher files.
        await stop();
        checkGeneration(generation);
        await options.repairRuntime?.('fresh_install');
        checkGeneration(generation);
        warmPromise = null;
        return await ensure(false, 'freshInstall');
      });
    },
    async warmRuntime() {
      await options.prepareRuntime?.();
      await warmRuntime();
    },
    stop: () => {
      cancelStartup();
      return lifecycleQueue.run('stop', stop);
    },
    invoke: (args, invokeOptions = {}) => runAsync(args, invokeOptions.timeoutMs),
  };
}

// ---------------------------------------------------------------------------
// Attached adapter — dev-mode knob for an externally-managed runtime
// ---------------------------------------------------------------------------

/**
 * Adapter for an externally-managed runtime (e.g. `uv run python -m
 * local_runtime --reload` started in a separate terminal). Skips spawn,
 * lockfile, and daemon CLI entirely — the client only probes `/health`
 * and uses the given URL.
 *
 * Used when CAIRNLY_RUNTIME_URL is set; intended for desktop dev iteration
 * where the runtime source is being hot-reloaded independently.
 */
export function createAttachedRuntimeCliAdapter(rawUrl: string): RuntimeCliAdapter {
  const url = rawUrl.replace(/\/+$/, '');
  let portFromUrl: number | null = null;
  try {
    const parsed = new URL(url);
    const port = Number.parseInt(parsed.port, 10);
    portFromUrl = Number.isFinite(port) && port > 0 ? port : null;
  } catch {
    portFromUrl = null;
  }

  async function probeStatus(): Promise<RuntimeCliStatus> {
    const health = await fetchRuntimeHealth(url);
    const healthy = health !== null && health.ok !== false;
    return {
      running: healthy,
      pid: typeof health?.pid === 'number' ? health.pid : null,
      port: portFromUrl,
      lockPath: null,
      version: typeof health?.version === 'string' ? health.version : null,
      authToken: null,
      healthy,
    };
  }

  return {
    commandInfo(): RuntimeCliCommandInfo {
      return {
        mode: 'packaged',
        command: `attached:${url}`,
        argsPrefix: [],
      };
    },

    authToken(): string | null {
      return null;
    },

    async status(): Promise<RuntimeCliStatus> {
      return probeStatus();
    },

    async ensureReady(): Promise<string> {
      await waitForHealth(url, RUNTIME_HEALTH_TIMEOUT_MS);
      await waitForReady(url, RUNTIME_READY_TIMEOUT_MS);
      return url;
    },

    async freshInstallAndStart(): Promise<string> {
      // Attach-mode: the client does not own the runtime process or install.
      // Treat "fresh install" as a readiness probe so dev onboarding keeps
      // working when CAIRNLY_RUNTIME_URL is intentionally set.
      await waitForHealth(url, RUNTIME_HEALTH_TIMEOUT_MS);
      await waitForReady(url, RUNTIME_READY_TIMEOUT_MS);
      return url;
    },

    async restart(): Promise<string> {
      // Attach-mode: the client does not own the runtime process. The external
      // runtime is expected to hot-reload itself; we just re-probe health.
      await waitForHealth(url, RUNTIME_HEALTH_TIMEOUT_MS);
      await waitForReady(url, RUNTIME_READY_TIMEOUT_MS);
      return url;
    },

    async stop(): Promise<void> {
      // no-op: attach mode does not own the process
    },

    async invoke(): Promise<RuntimeCliInvokeResult> {
      return {
        status: 1,
        stdout: '',
        stderr: 'runtime CLI invoke is not supported in attached mode (CAIRNLY_RUNTIME_URL)',
      };
    },
  };
}
