import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  ensurePackagedRuntimeBinaryResourceRoot,
  runtimeBootstrapOptions,
  runtimeInstallRoot,
  runtimeInstanceIdHash,
  runtimeLazyDependencyStatePath,
  runtimeLazyInstallLogPath,
  setupLogPathForRuntimeInstance,
  type EnsureRuntimeOptions,
  type RuntimeBootstrapClientName,
  type RuntimeBootstrapEvent,
  type RuntimeBootstrapTestHooks,
} from './runtime-bootstrap.js';
import { createLocalRuntimeCliAdapter, type RuntimeBootstrapOptions, type RuntimeCliAdapter, type RuntimeCliTestHooks } from './runtime-cli.js';
import { startBackgroundInstall } from './lifecycle/background-installer.js';
import {
  installLazyDependenciesUntilComplete,
  startLazyDependenciesInBackground,
} from './lifecycle/lazy-dependencies.js';
import type { RuntimeLazyDependencyGroup } from './lifecycle/runtime-constraints.js';
import { packageRootFromModuleUrl } from './package-root.js';
import { variant as currentVariant, type VariantManifest } from './variant.js';
import {
  installManagedToolchain,
  loadManagedToolLockFile,
  ToolchainInventory,
  type InstallManagedToolchainOptions,
  type ManagedToolLockFile,
  type ManagedToolName,
  type ArtifactDownloaderTimeouts,
  type ToolchainInstallProgress,
  type ToolchainInstallResult,
} from './toolchain/index.js';
import type { BackoffPolicyOptions } from '../runtime-supervision/backoff-policy.js';

export type RuntimeEnsurePrereqMode = 'required' | 'disabled' | 'detect-only';

export type RuntimeEnsurePrereqPhase =
  | 'queued'
  | 'checking'
  | 'downloading'
  | 'extracting'
  | 'publishing'
  | 'done'
  | 'unchanged'
  | 'failed';

export type RuntimeEnsureEvent =
  | {
      stage: 'stale_cleanup';
      phase: 'checking' | 'running' | 'done' | 'failed';
      message: string;
      detail?: Record<string, unknown>;
    }
  | {
      stage: 'prereq';
      tool: ManagedToolName;
      phase: RuntimeEnsurePrereqPhase;
      message: string;
      progress?: {
        bytes: number;
        total: number;
        bytesPerSecond: number;
        elapsedMs: number;
        url: string | null;
      };
      detail?: Record<string, unknown>;
    }
  | {
      stage: 'runtime';
      phase:
        | 'bootstrapping'
        | 'spawning'
        | 'waiting_for_process'
        | 'checking_health'
        | 'checking_ready'
        | 'starting'
        | 'waiting_for_health'
        | 'waiting_for_ready'
        | 'ready'
        | 'failed';
      message: string;
      detail?: Record<string, unknown>;
    };

export type RuntimeEnsureResult = {
  runtimeUrl: string;
  authToken: string | null;
  prereqs: {
    installed: string[];
    unchanged: string[];
  };
};

export type RuntimeEnsurePrereqOptions = {
  mode: RuntimeEnsurePrereqMode;
  tools?: ManagedToolName[];
  staleCleanup?: boolean;
  artifactBaseUrl?: string;
  /** Advanced override for tests or custom distributions. Defaults to the lock bundled with cairnly-runtime-bindings. */
  lock?: ManagedToolLockFile;
  /** Advanced override for tests or custom distributions. Defaults to the lock bundled with cairnly-runtime-bindings. */
  lockPath?: string;
  maxConcurrentDownloads?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  timeouts?: ArtifactDownloaderTimeouts;
  retry?: BackoffPolicyOptions;
};

export type RuntimeEnsureTestHooks = RuntimeBootstrapTestHooks & {
  installManagedToolchain?: (options: InstallManagedToolchainOptions) => Promise<ToolchainInstallResult>;
  onManagedPrereqsBackgroundSettled?: (result: ToolchainInstallResult) => void;
  onManagedPrereqsBackgroundFailed?: (error: unknown) => void;
  onLazyDependencyBackgroundSettled?: (group: RuntimeLazyDependencyGroup) => void;
  onLazyDependencyBackgroundFailed?: (group: RuntimeLazyDependencyGroup, error: unknown) => void;
};

export type RuntimeEnsureOptions = {
  clientName: RuntimeBootstrapClientName;
  clientVersion: string;
  clientUid?: string;
  runtimeInstance?: string;
  requiredRuntimeVersion?: string;
  variant?: VariantManifest;
  packagedRuntimeRequired?: boolean;
  prereqs?: RuntimeEnsurePrereqOptions;
  onEvent?: (event: RuntimeEnsureEvent) => void;
  force?: boolean;
  channel?: EnsureRuntimeOptions['channel'];
  scopeUserId?: string;
  runtimeBinaryPackageRoot?: string;
  runtimeBinaryResourceRoot?: string | null;
  runtimeBinaryEnv?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  testHooks?: RuntimeEnsureTestHooks;
  /**
   * Advanced compatibility hook for clients that already resolved a runtime
   * command (for example Desktop dev/source modes). The public ensure flow still
   * owns ordering, prereqs, logging, and event mapping.
   */
  runtimeBootstrapOptions?: RuntimeBootstrapOptions;
  runtimeCliTestHooks?: RuntimeCliTestHooks;
  runtimeCliAdapter?: RuntimeCliAdapter;
  lazyDependencies?: boolean;
};

const EMBEDDED_ARTIFACT_BASE_URL = '__CAIRNLY_ARTIFACT_BASE_URL__';
// Where managed prerequisites (uv, Python, Node.js, git) are mirrored. A
// packaged build embeds its own; source runs set ARTIFACT_BASE_URL.
const DEFAULT_ARTIFACT_BASE_URL = 'http://localhost:8081/cairnly';
const DEFAULT_SETUP_DOWNLOAD_CONCURRENCY = 2;
const DEFAULT_PREREQ_TOOLS: ManagedToolName[] = ['uv', 'python', 'node', 'git'];
const MAX_SETUP_LOG_BYTES = 5 * 1024 * 1024;
const STALE_RUNTIME_HOME_KNOWN_SUBDIRS = [
  'bin',
  'cache',
  'instances',
  'lib',
  'packaged',
  'python',
  'registry',
  'toolchain',
  'tools',
  'uv',
  'versions',
];

const TOOL_LABELS: Record<ManagedToolName, string> = {
  uv: 'uv',
  python: 'Python',
  node: 'Node.js',
  git: 'git',
};
const setupLogState = new WeakMap<RuntimeEnsureOptions, Map<string, string>>();

function defaultArtifactBaseUrl(): string {
  return process.env.ARTIFACT_BASE_URL
    ?? process.env.CAIRNLY_ARTIFACT_BASE_URL
    ?? (EMBEDDED_ARTIFACT_BASE_URL.startsWith('__')
      ? DEFAULT_ARTIFACT_BASE_URL
      : EMBEDDED_ARTIFACT_BASE_URL);
}

function effectivePrereqs(options: RuntimeEnsureOptions): RuntimeEnsurePrereqOptions {
  if (options.prereqs) return options.prereqs;
  return process.env.CAIRNLY_RUNTIME_URL?.trim()
    ? { mode: 'disabled' }
    : { mode: 'required', staleCleanup: true };
}

function setupPathOptions(options: RuntimeEnsureOptions): EnsureRuntimeOptions {
  return {
    clientName: options.clientName,
    clientVersion: options.clientVersion,
    clientUid: options.clientUid,
    runtimeInstance: options.runtimeInstance,
    requiredRuntimeVersion: options.requiredRuntimeVersion,
    variant: options.variant ?? currentVariant,
    packagedRuntimeRequired: options.packagedRuntimeRequired,
    channel: options.channel,
    scopeUserId: options.scopeUserId,
    runtimeBinaryPackageRoot: options.runtimeBinaryPackageRoot,
    runtimeBinaryResourceRoot: options.runtimeBinaryResourceRoot,
    runtimeBinaryEnv: options.runtimeBinaryEnv,
    fetchImpl: options.fetchImpl,
    testHooks: options.testHooks,
  };
}

function normalizeForLog(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => normalizeForLog(item, seen));
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (nested !== undefined) out[key] = normalizeForLog(nested, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function rotateSetupLogIfNeeded(path: string): void {
  try {
    if (statSync(path).size < MAX_SETUP_LOG_BYTES) return;
  } catch {
    return;
  }
  const rotated = `${path}.1`;
  rmSync(rotated, { force: true });
  renameSync(path, rotated);
}

function writeSetupLog(options: RuntimeEnsureOptions, event: RuntimeEnsureEvent): void {
  try {
    const path = setupLogPathForRuntimeInstance(setupPathOptions(options));
    mkdirSync(dirname(path), { recursive: true });
    rotateSetupLogIfNeeded(path);
    appendFileSync(
      path,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: event.stage === 'runtime' && event.phase === 'failed' ? 'error' : 'info',
        event: 'runtime.setup.progress',
        detail: normalizeForLog(event),
      })}\n`,
      'utf-8',
    );
  } catch {
    // Setup logging is diagnostic only. Never fail setup because logging failed.
  }
}

function shouldWriteSetupLog(options: RuntimeEnsureOptions, event: RuntimeEnsureEvent): boolean {
  if (event.stage !== 'prereq') return true;
  let state = setupLogState.get(options);
  if (!state) {
    state = new Map();
    setupLogState.set(options, state);
  }
  const key = `prereq:${event.tool}`;
  const signature = event.phase === 'failed'
    ? `${event.phase}:${event.message}`
    : event.phase;
  if (state.get(key) === signature) return false;
  state.set(key, signature);
  return true;
}

function emitSetupEvent(options: RuntimeEnsureOptions, event: RuntimeEnsureEvent): void {
  if (shouldWriteSetupLog(options, event)) {
    writeSetupLog(options, event);
  }
  options.onEvent?.(event);
}

export function runtimeSetupEventFromBootstrap(event: RuntimeBootstrapEvent): RuntimeEnsureEvent {
  switch (event.phase) {
    case 'starting_runtime':
    case 'spawning_runtime':
      return { stage: 'runtime', phase: 'spawning', message: event.message, detail: event.detail };
    case 'waiting_for_process':
      return { stage: 'runtime', phase: 'waiting_for_process', message: event.message, detail: event.detail };
    case 'waiting_for_health':
      return { stage: 'runtime', phase: 'checking_health', message: event.message, detail: event.detail };
    case 'waiting_for_ready':
      return { stage: 'runtime', phase: 'checking_ready', message: event.message, detail: event.detail };
    case 'runtime_ready':
      return { stage: 'runtime', phase: 'ready', message: event.message, detail: event.detail };
    case 'runtime_install_failed':
      return { stage: 'runtime', phase: 'failed', message: event.message, detail: event.detail };
    default:
      return { stage: 'runtime', phase: 'bootstrapping', message: event.message, detail: event.detail };
  }
}

function runtimeHomeLooksValid(runtimeHome: string): boolean {
  return STALE_RUNTIME_HOME_KNOWN_SUBDIRS.some((dir) => existsSync(join(runtimeHome, dir)));
}

function runStaleCleanup(options: RuntimeEnsureOptions): void {
  const runtimeHome = runtimeInstallRoot(setupPathOptions(options));
  emitSetupEvent(options, {
    stage: 'stale_cleanup',
    phase: 'checking',
    message: 'Checking setup folder',
    detail: { runtimeHome },
  });

  if (!existsSync(runtimeHome) || runtimeHomeLooksValid(runtimeHome)) {
    emitSetupEvent(options, {
      stage: 'stale_cleanup',
      phase: 'done',
      message: 'Setup folder is ready',
      detail: { runtimeHome, cleaned: false },
    });
    return;
  }

  let entries = 0;
  try {
    entries = readdirSync(runtimeHome).length;
  } catch {
    entries = -1;
  }

  emitSetupEvent(options, {
    stage: 'stale_cleanup',
    phase: 'running',
    message: 'Preparing setup folder',
    detail: { runtimeHome, entries },
  });
  try {
    rmSync(runtimeHome, { recursive: true, force: true });
    emitSetupEvent(options, {
      stage: 'stale_cleanup',
      phase: 'done',
      message: 'Setup folder is ready',
      detail: { runtimeHome, cleaned: true },
    });
  } catch (error) {
    emitSetupEvent(options, {
      stage: 'stale_cleanup',
      phase: 'failed',
      message: error instanceof Error ? error.message : 'Failed to prepare setup folder',
      detail: { runtimeHome, error },
    });
    throw error;
  }
}

function prereqMessage(tool: ManagedToolName, phase: RuntimeEnsurePrereqPhase): string {
  const label = TOOL_LABELS[tool];
  switch (phase) {
    case 'queued':
      return 'Waiting for an install slot';
    case 'checking':
      return `Checking ${label}`;
    case 'downloading':
      return `Downloading ${label}`;
    case 'extracting':
      return `Extracting ${label}`;
    case 'publishing':
      return `Publishing ${label}`;
    case 'done':
      return `${label} installed`;
    case 'unchanged':
      return `${label} is already installed`;
    case 'failed':
      return `${label} setup failed`;
  }
}

function emitToolchainProgress(options: RuntimeEnsureOptions, progress: ToolchainInstallProgress): void {
  for (const tool of progress.tools) {
    if (tool.status === 'pending') continue;
    emitSetupEvent(options, {
      stage: 'prereq',
      tool: tool.name,
      phase: tool.status,
      message: tool.error?.message ?? prereqMessage(tool.name, tool.status),
      progress: {
        bytes: tool.bytes,
        total: tool.total,
        bytesPerSecond: tool.bytesPerSecond,
        elapsedMs: tool.elapsedMs,
        url: tool.url,
      },
      detail: {
        version: tool.version,
        errorClass: tool.error?.class,
      },
    });
  }
}

function bundledManagedToolLockCandidates(): string[] {
  const packageRoot = packageRootFromModuleUrl(import.meta.url);
  return [
    join(packageRoot, 'prereqs.lock.json'),
    // Source-tree fallback for local development before the package is packed.
    join(packageRoot, '..', '..', 'release', 'prereqs.lock.json'),
  ];
}

function bundledManagedToolLockPath(): string | null {
  return bundledManagedToolLockCandidates().find((candidate) => existsSync(candidate)) ?? null;
}

async function loadSetupLock(prereqs: RuntimeEnsurePrereqOptions): Promise<ManagedToolLockFile> {
  if (prereqs.lock) return prereqs.lock;
  const lockPath = prereqs.lockPath ?? bundledManagedToolLockPath();
  if (lockPath) return await loadManagedToolLockFile(lockPath);
  throw new Error('ensureRuntime managed prereqs require the bundled prereqs.lock.json or a `lock`/`lockPath` override.');
}

async function detectManagedToolchain(
  options: RuntimeEnsureOptions,
  prereqs: RuntimeEnsurePrereqOptions,
  tools: ManagedToolName[],
): Promise<ToolchainInstallResult> {
  const lock = await loadSetupLock(prereqs);
  const inventory = ToolchainInventory.atRuntimeHome(runtimeInstallRoot(setupPathOptions(options)));
  const unchanged: ManagedToolName[] = [];
  for (const tool of tools) {
    const pin = lock[tool];
    emitSetupEvent(options, {
      stage: 'prereq',
      tool,
      phase: 'checking',
      message: prereqMessage(tool, 'checking'),
      detail: { version: pin?.version ?? null },
    });
    if (!pin) {
      emitSetupEvent(options, {
        stage: 'prereq',
        tool,
        phase: 'failed',
        message: `Missing managed tool pin for ${tool}`,
      });
      continue;
    }
    const matches = await inventory.matchesPinned(tool, pin);
    emitSetupEvent(options, {
      stage: 'prereq',
      tool,
      phase: matches ? 'unchanged' : 'failed',
      message: matches ? prereqMessage(tool, 'unchanged') : `${TOOL_LABELS[tool]} is not installed`,
      detail: { version: pin.version },
    });
    if (matches) unchanged.push(tool);
  }
  return { installed: [], unchanged };
}

async function runManagedPrereqs(
  options: RuntimeEnsureOptions,
): Promise<ToolchainInstallResult> {
  const prereqs = effectivePrereqs(options);
  if (prereqs.mode === 'disabled') return { installed: [], unchanged: [] };
  const tools = prereqs.tools ?? DEFAULT_PREREQ_TOOLS;
  if (tools.length === 0) return { installed: [], unchanged: [] };

  if (prereqs.mode === 'detect-only') {
    return await detectManagedToolchain(options, prereqs, tools);
  }

  const lock = await loadSetupLock(prereqs);
  for (const tool of tools) {
    emitSetupEvent(options, {
      stage: 'prereq',
      tool,
      phase: 'queued',
      message: prereqMessage(tool, 'queued'),
      detail: { version: lock[tool]?.version ?? null },
    });
  }

  const install = options.testHooks?.installManagedToolchain ?? installManagedToolchain;
  return await install({
    baseUrl: prereqs.artifactBaseUrl ?? defaultArtifactBaseUrl(),
    lock,
    tools,
    runtimeHome: runtimeInstallRoot(setupPathOptions(options)),
    signal: prereqs.signal,
    maxConcurrentDownloads: prereqs.maxConcurrentDownloads ?? DEFAULT_SETUP_DOWNLOAD_CONCURRENCY,
    onProgress: (progress) => emitToolchainProgress(options, progress),
    fetch: prereqs.fetch,
    timeouts: prereqs.timeouts,
  });
}

function managedPrereqTools(options: RuntimeEnsureOptions): ManagedToolName[] {
  const prereqs = effectivePrereqs(options);
  if (prereqs.mode === 'disabled') return [];
  return prereqs.tools ?? DEFAULT_PREREQ_TOOLS;
}

function managedPrereqBackgroundKey(options: RuntimeEnsureOptions, tools: ManagedToolName[]): string {
  const prereqs = effectivePrereqs(options);
  return JSON.stringify({
    runtimeHome: runtimeInstallRoot(setupPathOptions(options)),
    mode: prereqs.mode,
    tools,
    lockPath: prereqs.lockPath ?? 'bundled',
    hasInlineLock: Boolean(prereqs.lock),
    artifactBaseUrl: prereqs.artifactBaseUrl ?? defaultArtifactBaseUrl(),
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emitManagedPrereqRetry(
  options: RuntimeEnsureOptions,
  tools: ManagedToolName[],
  error: unknown,
  attempt: number,
  delayMs: number,
): void {
  const message = errorMessage(error);
  const nextRetryAt = delayMs > 0 ? Date.now() + delayMs : Date.now();
  for (const tool of tools) {
    emitSetupEvent(options, {
      stage: 'prereq',
      tool,
      phase: 'failed',
      message,
      detail: {
        attempt,
        retryDelayMs: delayMs,
        nextRetryAt,
        error,
      },
    });
  }
}

function startManagedPrereqsInBackground(options: RuntimeEnsureOptions): Promise<ToolchainInstallResult> | null {
  const tools = managedPrereqTools(options);
  if (tools.length === 0) return null;

  const key = managedPrereqBackgroundKey(options, tools);
  return startBackgroundInstall({
    key,
    signal: effectivePrereqs(options).signal,
    retry: {
      ...effectivePrereqs(options).retry,
      maxFailures: Number.POSITIVE_INFINITY,
    },
    run: () => runManagedPrereqs(options),
    onRetry: (error, retry) => emitManagedPrereqRetry(options, tools, error, retry.attempt, retry.delayMs),
    onSettled: (result) => options.testHooks?.onManagedPrereqsBackgroundSettled?.(result),
    onFailed: (error) => options.testHooks?.onManagedPrereqsBackgroundFailed?.(error),
    failureValue: () => ({ installed: [], unchanged: [] }),
  });
}

function createSetupRuntimeAdapter(options: RuntimeEnsureOptions): RuntimeCliAdapter {
  if (options.runtimeCliAdapter) return options.runtimeCliAdapter;
  const resolvedBootstrapOptions = options.runtimeBootstrapOptions ?? {
    ...runtimeBootstrapOptions(setupPathOptions(options)),
    fetchImpl: options.fetchImpl,
  };
  const previousBootstrapEvent = resolvedBootstrapOptions.onBootstrapEvent;
  const bootstrapOptions: RuntimeBootstrapOptions = {
    ...resolvedBootstrapOptions,
    onBootstrapEvent: (event) => {
      previousBootstrapEvent?.(event);
      emitSetupEvent(options, runtimeSetupEventFromBootstrap(event));
    },
  };
  return createLocalRuntimeCliAdapter(bootstrapOptions, options.runtimeCliTestHooks);
}

function supportsLazyDependencyInstall(adapter: RuntimeCliAdapter): boolean {
  const info = adapter.commandInfo();
  return info.mode === 'packaged' && !info.command.startsWith('attached:');
}

function lazyDependencyOptions(
  options: RuntimeEnsureOptions,
  adapter: RuntimeCliAdapter,
) {
  const prereqs = effectivePrereqs(options);
  const pathOptions = setupPathOptions(options);
  return {
    adapter,
    statePathFor: (group: RuntimeLazyDependencyGroup) => runtimeLazyDependencyStatePath(pathOptions, group),
    logPath: runtimeLazyInstallLogPath(pathOptions),
    signal: prereqs.signal,
    retry: prereqs.retry,
    onBackgroundSettled: (group: RuntimeLazyDependencyGroup) => {
      options.testHooks?.onLazyDependencyBackgroundSettled?.(group);
    },
    onBackgroundFailed: (group: RuntimeLazyDependencyGroup, error: unknown) => {
      options.testHooks?.onLazyDependencyBackgroundFailed?.(group, error);
    },
  };
}

async function ensureLazyDependenciesForFullMode(
  options: RuntimeEnsureOptions,
  adapter: RuntimeCliAdapter,
): Promise<void> {
  if (options.lazyDependencies === true || !supportsLazyDependencyInstall(adapter)) return;
  await adapter.warmRuntime?.();
  await installLazyDependenciesUntilComplete(lazyDependencyOptions(options, adapter));
}

function startLazyDependenciesForBackgroundMode(
  options: RuntimeEnsureOptions,
  adapter: RuntimeCliAdapter,
): void {
  if (options.lazyDependencies !== true || !supportsLazyDependencyInstall(adapter)) return;
  startLazyDependenciesInBackground(lazyDependencyOptions(options, adapter));
}

async function ensureSetupRuntimeReady(
  options: RuntimeEnsureOptions,
  adapter: RuntimeCliAdapter,
): Promise<{ runtimeUrl: string; authToken: string | null }> {
  if (!options.runtimeBootstrapOptions) {
    emitSetupEvent(options, {
      stage: 'runtime',
      phase: 'bootstrapping',
      message: 'Bootstrapping runtime',
      detail: {
        instanceId: runtimeInstanceIdHash(setupPathOptions(options)),
      },
    });
  }
  const runtimeUrl = await adapter.ensureReady();
  if (!options.runtimeBootstrapOptions) {
    emitSetupEvent(options, {
      stage: 'runtime',
      phase: 'ready',
      message: 'Runtime is ready',
      detail: { runtimeUrl },
    });
  }
  return { runtimeUrl, authToken: adapter.authToken() };
}

export async function ensureRuntime(options: RuntimeEnsureOptions): Promise<RuntimeEnsureResult> {
  // For the packaged-runtime flow, fetch the host platform's binary from the
  // manifest's public URL when it isn't bundled (cli/vscode ship manifest-only;
  // desktop bundles its own and skips this). Point the adapter at the staged
  // cache so the binary resolves.
  const packagedResourceRoot = await ensurePackagedRuntimeBinaryResourceRoot({
    ...setupPathOptions(options),
    fetchImpl: options.fetchImpl,
  });
  const adapterOptions = packagedResourceRoot
    ? { ...options, runtimeBinaryResourceRoot: packagedResourceRoot }
    : options;
  const adapter = createSetupRuntimeAdapter(adapterOptions);
  try {
    if (effectivePrereqs(options).staleCleanup) {
      // Legacy installer cleanup may only run when the CLI confirms this
      // instance is stopped. It must not interpret lock files or guess after
      // a failed command. The ensure command still owns daemon startup.
      const status = await adapter.status().catch(() => null);
      if (status && !status.running) runStaleCleanup(options);
    }
    startManagedPrereqsInBackground(options);
    await ensureLazyDependenciesForFullMode(adapterOptions, adapter);
    const runtime = await ensureSetupRuntimeReady(options, adapter);
    startLazyDependenciesForBackgroundMode(adapterOptions, adapter);
    return {
      runtimeUrl: runtime.runtimeUrl,
      authToken: runtime.authToken,
      prereqs: {
        installed: [],
        unchanged: [],
      },
    };
  } catch (error) {
    emitSetupEvent(options, {
      stage: 'runtime',
      phase: 'failed',
      message: error instanceof Error ? error.message : 'Runtime startup failed',
      detail: { error },
    });
    throw error;
  }
}
