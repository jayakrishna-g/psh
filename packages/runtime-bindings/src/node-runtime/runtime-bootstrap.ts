/**
 * Node-only runtime bootstrap helpers.
 *
 * This entrypoint intentionally imports Node APIs and must not be imported by
 * renderer/React bundles. Desktop main, CLI, and VS Code extension host code
 * can use it to share runtime install/update/repair behavior.
 */

import { httpResponse } from '../core/http.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, type Stats } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import execa from 'execa';

import { runtimeConstraintsFile } from './lifecycle/runtime-constraints.js';
import { downloadRuntimeBinary } from './runtime-binary-download.js';
import {
  RUNTIME_BINARY_DIR_NAME,
  RUNTIME_BINARY_MANIFEST_NAME,
  resolveRuntimeBinary,
  resolveRuntimeBinaryDownloadEntry,
  runtimeBinaryInstallCapabilities,
  runtimePlatformKey,
} from './runtime-binary.js';
import type { RuntimeBootstrapOptions } from './runtime-cli.js';
import { isSemverLikeGte } from './semver-utils.js';
import { variant as currentVariant, type VariantManifest } from './variant.js';

export type RuntimeBootstrapPhase =
  | 'runtime_bootstrapping'
  | 'configuring_runtime'
  | 'verifying_packaged_runtime'
  | 'checking_runtime'
  | 'checking_runtime_status'
  | 'installing_bootstrap'
  | 'installing_runtime'
  | 'warming_packaged_runtime'
  | 'starting_runtime'
  | 'stopping_runtime'
  | 'spawning_runtime'
  | 'waiting_for_process'
  | 'waiting_for_health'
  | 'waiting_for_ready'
  | 'runtime_ready'
  | 'runtime_install_failed';

export type RuntimeBootstrapEvent = {
  phase: RuntimeBootstrapPhase;
  message: string;
  detail?: Record<string, unknown>;
};

export type RuntimeBootstrapClientName = 'desktop' | 'cli' | 'vscode-extension';

export type EnsureRuntimeOptions = {
  clientName: RuntimeBootstrapClientName;
  clientVersion: string;
  /** Stable per-client install identity. Raw value is written to runtime.lock; paths use a hash. */
  clientUid?: string;
  /** Optional logical runtime instance name. Defaults to clientName. */
  runtimeInstance?: string;
  variant?: VariantManifest;
  requiredRuntimeVersion?: string;
  runtimeVersionRange?: string;
  channel?: 'latest' | string;
  scopeUserId?: string;
  pythonVersion?: string;
  uvVersion?: string;
  uvInstallUrl?: string;
  runtimeBinaryPackageRoot?: string;
  runtimeBinaryResourceRoot?: string | null;
  runtimeBinaryEnv?: NodeJS.ProcessEnv;
  packagedRuntimeRequired?: boolean;
  fetchImpl?: typeof fetch;
  onProgress?: (event: RuntimeBootstrapEvent) => void;
  testHooks?: RuntimeBootstrapTestHooks;
};

export type RuntimeInstallResult = {
  installed: boolean;
  runtimeBinary: string;
  version: string | null;
};

export type RuntimeReadyResult = RuntimeInstallResult & {
  runtimeUrl: string;
  authToken: string | null;
};

export type RuntimeBootstrapTestHooks = {
  downloadText?: (url: string) => Promise<string>;
  runSync?: (
    command: string,
    args: string[],
    options: {
      cwd?: string;
      env: NodeJS.ProcessEnv;
      timeoutMs: number;
    },
  ) => {
    status: number | null;
    stdout: string;
    stderr: string;
    error?: Error;
  };
};

export type RuntimeInstallErrorKind =
  | 'network'
  | 'missing_shell'
  | 'uv_install_failed'
  | 'runtime_install_failed'
  | 'version_mismatch'
  | 'unknown';

export class RuntimeInstallError extends Error {
  readonly kind: RuntimeInstallErrorKind;
  readonly guidance: string;

  constructor(kind: RuntimeInstallErrorKind, message: string, guidance: string, cause?: Error) {
    super(message, { cause });
    this.name = 'RuntimeInstallError';
    this.kind = kind;
    this.guidance = guidance;
  }
}

const DEFAULT_PYTHON_VERSION = '3.12';
const DEFAULT_UV_VERSION = '0.11.11';
const DEFAULT_PYPI_INDEX_URL = 'https://pypi.org/simple/';
const DEFAULT_UV_INDEX_STRATEGY = 'first-index';
const MANAGED_PYTHON_FLAG = '--managed-python';
const EMBEDDED_RUNTIME_PYPI_INDEX_URL = '__CAIRNLY_RUNTIME_PYPI_INDEX_URL__';
const EMBEDDED_PYPI_EXTRA_INDEX_URL = '__CAIRNLY_PYPI_EXTRA_INDEX_URL__';

function emit(options: EnsureRuntimeOptions, phase: RuntimeBootstrapPhase, message: string, detail?: Record<string, unknown>): void {
  options.onProgress?.({ phase, message, detail });
}

function effectiveVariant(options?: Pick<EnsureRuntimeOptions, 'variant'>): VariantManifest {
  return options?.variant ?? currentVariant;
}

/** Default per-variant home directory name, independent of host OS or user home. */
export function runtimeVariantHomeDirectory(
  variant: Pick<VariantManifest, 'dataDir'> = currentVariant,
): string {
  return `.${variant.dataDir}`;
}

export function runtimeInstallRoot(options: Pick<EnsureRuntimeOptions, 'variant'> = {}): string {
  if (process.env.CAIRNLY_RUNTIME_HOME) return process.env.CAIRNLY_RUNTIME_HOME;
  return join(cairnlyHomeRoot(options), 'runtime');
}

export function legacyRuntimeInstallRoot(options: Pick<EnsureRuntimeOptions, 'variant'> = {}): string {
  const variant = effectiveVariant(options);
  const suffix = variant.variant === 'prod' ? '' : `-${variant.variant}`;
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Cairnly', `Runtime${suffix}`);
  }
  return join(homedir(), `.cairnly-runtime${suffix}`);
}

export function cairnlyHomeRoot(options: Pick<EnsureRuntimeOptions, 'variant'> = {}): string {
  if (process.env.CAIRNLY_HOME) return process.env.CAIRNLY_HOME;
  const variant = effectiveVariant(options);
  return join(homedir(), runtimeVariantHomeDirectory(variant));
}

export function runtimeDataRoot(options: Pick<EnsureRuntimeOptions, 'variant'> = {}): string {
  return process.env.CAIRNLY_DATA_DIR ?? cairnlyHomeRoot(options);
}

export function runtimeLogRoot(options: Pick<EnsureRuntimeOptions, 'variant'> = {}): string {
  return process.env.CAIRNLY_LOG_DIR ?? join(cairnlyHomeRoot(options), 'logs');
}

export function runtimeLauncherPath(options: Pick<EnsureRuntimeOptions, 'variant'> = {}): string {
  const variant = effectiveVariant(options);
  const root = runtimeInstallRoot({ variant });
  const executable = process.platform === 'win32'
    ? `${variant.runtimeCommand}.cmd`
    : variant.runtimeCommand;
  return join(root, 'bin', executable);
}

// The real `uv tool install` entry point (a native `.exe` trampoline on Windows,
// a shell launcher on POSIX) — what we SPAWN. Unlike `runtimeLauncherPath()`
// (the PATH-visible `.cmd`/symlink alias), spawning this directly avoids the
// Node `.cmd`-needs-`shell:true` restriction and the cmd.exe console window.
export function runtimeExecutablePath(options: Pick<EnsureRuntimeOptions, 'variant'> = {}): string {
  const root = runtimeInstallRoot({ variant: effectiveVariant(options) });
  const executable = process.platform === 'win32' ? 'cairnly-local-runtime.exe' : 'cairnly-local-runtime';
  return join(root, 'tools', 'bin', executable);
}

// Must match PYAPP_PROJECT_NAME baked by scripts/build-runtime-pyapp.mjs. PyApp's
// install-dir override env var is the literal uppercased project name (hyphens
// kept), so all channels share one var name — making a per-channel install dir
// mandatory to isolate beta/stable/dev.
const RUNTIME_PYAPP_PROJECT_NAME = 'cairnly-local-runtime';

export function packagedRuntimeInstallDirEnvKey(): string {
  return `PYAPP_INSTALL_DIR_${RUNTIME_PYAPP_PROJECT_NAME.toUpperCase()}`;
}

export type RuntimeInstancePathOptions = Pick<
  EnsureRuntimeOptions,
  'variant' | 'clientName' | 'clientVersion' | 'requiredRuntimeVersion' | 'scopeUserId'
> & {
  runtimeInstance?: string;
  clientUid?: string;
  platformKey?: string;
};

const SAFE_RUNTIME_PATH_SEGMENT = /[^A-Za-z0-9._-]+/g;

function runtimePathSegment(value: string | null | undefined, fallback: string): string {
  const normalized = (value ?? '').trim().replace(SAFE_RUNTIME_PATH_SEGMENT, '-').replace(/^-+|-+$/g, '');
  if (!normalized || normalized === '.' || normalized === '..') return fallback;
  return normalized;
}

export type RuntimeVersionLayoutSegments = Readonly<{
  version: string;
  platformKey: string;
  versionDir: readonly string[];
  packagedRuntimeBinaryPath: readonly string[];
  pyappInstallDir: readonly string[];
}>;

/**
 * Host-independent runtime layout contract. Callers join these segments with
 * native paths locally or POSIX paths for an SSH target.
 */
export function runtimeVersionLayoutSegments(options: {
  runtimeVersion: string;
  platformKey?: string | null;
  packagedRuntimeFileName?: string;
}): RuntimeVersionLayoutSegments {
  const version = runtimePathSegment(options.runtimeVersion, 'unknown-version');
  const platformKey = runtimePathSegment(options.platformKey, 'unknown-platform');
  const packagedRuntimeFileName = runtimePathSegment(options.packagedRuntimeFileName, 'runtime');
  const versionDir = ['versions', version] as const;
  return {
    version,
    platformKey,
    versionDir,
    packagedRuntimeBinaryPath: [...versionDir, 'packaged', platformKey, packagedRuntimeFileName],
    pyappInstallDir: [...versionDir, 'pyapp', platformKey, 'pyapp'],
  };
}

function runtimeTargetVersion(options: Pick<EnsureRuntimeOptions, 'clientVersion' | 'requiredRuntimeVersion'>): string {
  return options.requiredRuntimeVersion || options.clientVersion;
}

function runtimeVersionSegment(options: Pick<EnsureRuntimeOptions, 'clientVersion' | 'requiredRuntimeVersion'>): string {
  return runtimePathSegment(runtimeTargetVersion(options), 'unknown-version');
}

export function runtimeVersionDir(
  options: Pick<EnsureRuntimeOptions, 'variant' | 'clientVersion' | 'requiredRuntimeVersion'>,
): string {
  const layout = runtimeVersionLayoutSegments({ runtimeVersion: runtimeTargetVersion(options) });
  return join(runtimeInstallRoot(options), ...layout.versionDir);
}

export function runtimeInstanceName(options: Pick<EnsureRuntimeOptions, 'clientName'> & { runtimeInstance?: string }): string {
  return runtimePathSegment(options.runtimeInstance ?? options.clientName, 'default');
}

export function runtimeInstanceScope(options: Pick<EnsureRuntimeOptions, 'scopeUserId'> = {}): string {
  return runtimePathSegment(options.scopeUserId, 'user-default');
}

export function runtimeInstanceRawClientUid(options: Pick<RuntimeInstancePathOptions, 'clientUid'> = {}): string {
  const uid = options.clientUid?.trim();
  return uid || 'client-default';
}

export function runtimeInstanceClientUid(options: Pick<RuntimeInstancePathOptions, 'clientUid'> = {}): string {
  const uid = runtimeInstanceRawClientUid(options);
  if (uid === 'client-default') return uid;
  return createHash('sha256').update(uid).digest('hex').slice(0, 16);
}

export function runtimeInstancePlatformKey(options: Pick<RuntimeInstancePathOptions, 'platformKey'> = {}): string {
  return runtimePathSegment(options.platformKey, runtimePlatformKey());
}

export function runtimeInstanceDir(options: RuntimeInstancePathOptions): string {
  return join(runtimeInstallRoot(options), 'instances', runtimeInstanceIdHash(options));
}

export function runtimeInstanceIdHashFromSegments(segments: {
  runtimeVersion: string;
  platformKey?: string;
  client: string;
  clientUid: string;
  scope?: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify({
      runtimeVersion: runtimePathSegment(segments.runtimeVersion, 'unknown-version'),
      platformKey: runtimePathSegment(segments.platformKey, runtimePlatformKey()),
      client: runtimePathSegment(segments.client, 'default'),
      clientUid: runtimePathSegment(segments.clientUid, 'client-default'),
      // Keep the historical default segment so removing the unused profile
      // option does not rotate existing production daemon instance ids.
      profile: 'default',
      scope: runtimePathSegment(segments.scope, 'user-default'),
    }))
    .digest('hex')
    .slice(0, 16);
}

export function runtimeInstanceIdHash(options: RuntimeInstancePathOptions): string {
  return runtimeInstanceIdHashFromSegments({
    runtimeVersion: runtimeVersionSegment(options),
    platformKey: runtimeInstancePlatformKey(options),
    client: runtimeInstanceName(options),
    clientUid: runtimeInstanceClientUid(options),
    scope: runtimeInstanceScope(options),
  });
}

export function runtimeInstanceLogsDir(options: RuntimeInstancePathOptions): string {
  return process.env.CAIRNLY_RUNTIME_LOG_DIR ?? join(runtimeLogRoot(options), 'runtime', runtimeInstanceIdHash(options));
}

export function runtimeInstanceLogPath(options: RuntimeInstancePathOptions): string {
  return join(runtimeInstanceLogsDir(options), 'runtime.log');
}

export function runtimeServerLogPath(options: RuntimeInstancePathOptions): string {
  return join(runtimeInstanceLogsDir(options), 'server.log');
}

export function runtimeAccessLogPath(options: RuntimeInstancePathOptions): string {
  return join(runtimeInstanceLogsDir(options), 'access.log');
}

export function setupLogPathForRuntimeInstance(options: RuntimeInstancePathOptions): string {
  return join(runtimeInstanceLogsDir(options), 'setup.ndjson');
}

export function onboardingLogPathForRuntimeInstance(options: RuntimeInstancePathOptions): string {
  return setupLogPathForRuntimeInstance(options);
}

// Lazy background dependency install gets its OWN log (not setup.ndjson) so the
// background install timeline is separable from the hot-path setup log.
export function runtimeLazyInstallLogPath(options: RuntimeInstancePathOptions): string {
  return join(runtimeInstanceLogsDir(options), 'lazy-install.ndjson');
}

// Per-group lazy dependency state lives in its OWN file (one per group), kept
// out of the shared runtime registry record so concurrent groups never race on
// a single file and a registry-record rewrite never wipes it.
export function runtimeLazyDependencyStatePath(
  options: RuntimeInstancePathOptions,
  group: string,
): string {
  return join(runtimeInstanceLogsDir(options), `lazy-${group}.json`);
}

export function runtimeInstanceEnv(options: RuntimeInstancePathOptions): NodeJS.ProcessEnv {
  const runtimeHome = runtimeInstallRoot(options);
  const cairnlyHome = cairnlyHomeRoot(options);
  const dataRoot = runtimeDataRoot(options);
  const logRoot = runtimeLogRoot(options);
  const instanceDir = runtimeInstanceDir(options);
  const logDir = runtimeInstanceLogsDir(options);
  const clientId = runtimeInstanceName(options);
  const clientUid = runtimeInstanceRawClientUid(options);
  const clientUidHash = runtimeInstanceClientUid(options);
  const instanceId = runtimeInstanceIdHash(options);
  const platformKey = runtimeInstancePlatformKey(options);
  return {
    CAIRNLY_HOME: cairnlyHome,
    CAIRNLY_DATA_DIR: dataRoot,
    CAIRNLY_RUNTIME_HOME: runtimeHome,
    CAIRNLY_RUNTIME_INSTANCE_DIR: instanceDir,
    CAIRNLY_LOG_DIR: logRoot,
    CAIRNLY_RUNTIME_LOG_DIR: logDir,
    CAIRNLY_RUNTIME_LOG_ID: instanceId,
    CAIRNLY_RUNTIME_VERSION: runtimeTargetVersion(options),
    CAIRNLY_RUNTIME_INSTANCE: clientId,
    CAIRNLY_RUNTIME_CLIENT_ID: clientId,
    CAIRNLY_RUNTIME_CLIENT_UID: clientUid,
    CAIRNLY_RUNTIME_CLIENT_UID_HASH: clientUidHash,
    CAIRNLY_RUNTIME_INSTANCE_ID: instanceId,
    CAIRNLY_RUNTIME_PLATFORM_KEY: platformKey,
    CAIRNLY_RUNTIME_REGISTRY_RECORD: runtimeRegistryRecordPath(options),
    RUNTIME_USER_TIMEZONE: runtimeUserTimeZone(),
  };
}

// Deterministic, version/platform-scoped PyApp install dir under the variant
// runtime root. PyApp creates it on first run and reuses it when present.
export function packagedRuntimeInstallDir(options: RuntimeInstancePathOptions): string {
  const layout = runtimeVersionLayoutSegments({
    runtimeVersion: runtimeTargetVersion(options),
    platformKey: runtimeInstancePlatformKey(options),
  });
  return join(runtimeInstallRoot(options), ...layout.pyappInstallDir);
}

export function packagedRuntimeEnvironmentExecutablePath(
  options: RuntimeInstancePathOptions,
  commandName: string,
): string {
  if (!/^[A-Za-z0-9._-]+$/.test(commandName)) {
    throw new Error(`Invalid managed runtime command name: ${commandName}`);
  }
  return process.platform === 'win32'
    ? join(packagedRuntimeInstallDir(options), 'Scripts', `${commandName}.exe`)
    : join(packagedRuntimeInstallDir(options), 'bin', commandName);
}

export function packagedRuntimeCacheDir(options: RuntimeInstancePathOptions): string {
  return join(runtimeInstallRoot(options), 'cache', 'uv');
}

export type PackagedRuntimeArtifactState = 'missing' | 'staged';

export type PackagedRuntimeArtifactRecord = {
  schemaVersion: 1;
  recordType: 'packaged-runtime-artifact';
  id: string;
  runtimeVersion: string;
  platformKey: string;
  state: PackagedRuntimeArtifactState;
  sourcePath: string | null;
  stagedPath: string;
  sha256: string | null;
  stagedAt: string | null;
  checkedAt: string;
  failureReason: string | null;
};

export type RuntimePyAppState = 'missing' | 'present' | 'checking' | 'ready' | 'failed';

export type RuntimePyAppRegistryState = {
  state: RuntimePyAppState;
  installDir: string;
  installDirExists: boolean;
  lastWarmAttemptAt: string | null;
  lastWarmSucceededAt: string | null;
  lastFailureReason: string | null;
};

export type RuntimeRegistryRecord = {
  schemaVersion: 1;
  instanceId: string;
  runtimeVersion: string;
  client: string;
  clientUid: string;
  scope: string;
  updatedAt: string;
  packagedArtifactId: string;
  pyapp: RuntimePyAppRegistryState;
  paths: {
    cairnlyHome: string;
    runtimeHome: string;
    logDir: string;
    instanceDir: string;
    pyappDir: string;
    lockPath: string;
    setupLogPath: string;
    runtimeLogPath: string;
    serverLogPath: string;
    accessLogPath: string;
  };
};

export function runtimeRegistryInstancesDir(options: Pick<EnsureRuntimeOptions, 'variant'> = {}): string {
  return join(runtimeInstallRoot(options), 'registry', 'instances');
}

export function runtimeRegistryVersionsDir(options: Pick<EnsureRuntimeOptions, 'variant'> = {}): string {
  return join(runtimeInstallRoot(options), 'registry', 'versions');
}

export function packagedRuntimeArtifactId(options: Pick<EnsureRuntimeOptions, 'clientVersion' | 'requiredRuntimeVersion'>): string {
  return `packaged-${runtimeVersionSegment(options)}`;
}

export function packagedRuntimeArtifactRecordPath(
  options: Pick<EnsureRuntimeOptions, 'variant' | 'clientVersion' | 'requiredRuntimeVersion'>,
): string {
  return join(runtimeRegistryVersionsDir(options), `${runtimeVersionSegment(options)}.json`);
}

export function runtimePyAppRegistryState(options: RuntimeInstancePathOptions): RuntimePyAppRegistryState {
  const installDir = packagedRuntimeInstallDir(options);
  const installDirExists = existsSync(installDir);
  return {
    state: installDirExists ? 'present' : 'missing',
    installDir,
    installDirExists,
    lastWarmAttemptAt: null,
    lastWarmSucceededAt: null,
    lastFailureReason: null,
  };
}

export function runtimeRegistryRecord(options: RuntimeInstancePathOptions): RuntimeRegistryRecord {
  const instanceId = runtimeInstanceIdHash(options);
  const instanceDir = runtimeInstanceDir(options);
  const runtimeVersion = runtimeVersionSegment(options);
  const client = runtimeInstanceName(options);
  const clientUid = runtimeInstanceClientUid(options);
  const scope = runtimeInstanceScope(options);
  return {
    schemaVersion: 1,
    instanceId,
    runtimeVersion,
    client,
    clientUid,
    scope,
    updatedAt: new Date().toISOString(),
    packagedArtifactId: packagedRuntimeArtifactId(options),
    pyapp: runtimePyAppRegistryState(options),
    paths: {
      cairnlyHome: cairnlyHomeRoot(options),
      runtimeHome: runtimeInstallRoot(options),
      logDir: runtimeInstanceLogsDir(options),
      instanceDir,
      pyappDir: packagedRuntimeInstallDir(options),
      lockPath: join(instanceDir, 'runtime.lock'),
      setupLogPath: setupLogPathForRuntimeInstance(options),
      runtimeLogPath: runtimeInstanceLogPath(options),
      serverLogPath: runtimeServerLogPath(options),
      accessLogPath: runtimeAccessLogPath(options),
    },
  };
}

export function runtimeRegistryRecordPath(options: RuntimeInstancePathOptions): string {
  return join(runtimeRegistryInstancesDir(options), `${runtimeInstanceIdHash(options)}.json`);
}

export function writeRuntimeRegistryRecord(
  options: RuntimeInstancePathOptions,
): string {
  const recordPath = runtimeRegistryRecordPath(options);
  mkdirSync(dirname(recordPath), { recursive: true });
  writeFileAtomic(recordPath, `${JSON.stringify(runtimeRegistryRecord(options), null, 2)}\n`);
  return recordPath;
}

export function packagedRuntimeArtifactRecord(
  options: Pick<EnsureRuntimeOptions, 'variant' | 'clientVersion' | 'requiredRuntimeVersion'>,
  artifact: {
    platformKey: string;
    state: PackagedRuntimeArtifactState;
    sourcePath: string | null;
    stagedPath: string;
    sha256: string | null;
    stagedAt: string | null;
    failureReason?: string | null;
  },
): PackagedRuntimeArtifactRecord {
  return {
    schemaVersion: 1,
    recordType: 'packaged-runtime-artifact',
    id: packagedRuntimeArtifactId(options),
    runtimeVersion: runtimeVersionSegment(options),
    platformKey: artifact.platformKey,
    state: artifact.state,
    sourcePath: artifact.sourcePath,
    stagedPath: artifact.stagedPath,
    sha256: artifact.sha256,
    stagedAt: artifact.stagedAt,
    checkedAt: new Date().toISOString(),
    failureReason: artifact.failureReason ?? null,
  };
}

function readPackagedRuntimeArtifactRecord(
  options: Pick<EnsureRuntimeOptions, 'variant' | 'clientVersion' | 'requiredRuntimeVersion'>,
): Partial<PackagedRuntimeArtifactRecord> | null {
  try {
    return JSON.parse(readFileSync(packagedRuntimeArtifactRecordPath(options), 'utf-8')) as Partial<PackagedRuntimeArtifactRecord>;
  } catch {
    return null;
  }
}

export function writePackagedRuntimeArtifactRecord(
  options: Pick<EnsureRuntimeOptions, 'variant' | 'clientVersion' | 'requiredRuntimeVersion'>,
  artifact: Parameters<typeof packagedRuntimeArtifactRecord>[1],
): string {
  const recordPath = packagedRuntimeArtifactRecordPath(options);
  mkdirSync(dirname(recordPath), { recursive: true });
  writeFileAtomic(recordPath, `${JSON.stringify(packagedRuntimeArtifactRecord(options, artifact), null, 2)}\n`);
  return recordPath;
}

export function stagedPackagedRuntimeBinaryPath(
  _sourcePath: string,
  platformKey: string,
  options: RuntimeInstancePathOptions,
): string {
  const layout = runtimeVersionLayoutSegments({
    runtimeVersion: runtimeTargetVersion(options),
    platformKey,
    packagedRuntimeFileName: process.platform === 'win32' ? 'runtime.exe' : 'runtime',
  });
  return join(runtimeInstallRoot(options), ...layout.packagedRuntimeBinaryPath);
}

function stagePackagedRuntimeBinary(
  sourcePath: string,
  destinationPath: string,
  recordedSha256: string | null,
): { staged: boolean; sha256: string | null } {
  const sourceStat = statSync(sourcePath);
  if (!sourceStat.isFile()) {
    throw new Error(`Packaged runtime path is not a file: ${sourcePath}`);
  }

  try {
    const destinationStat = statSync(destinationPath);
    if (destinationStat.isFile() && destinationStat.size === sourceStat.size) {
      // A staged copy carries its source's mtime, so an unchanged size and
      // mtime identify it without hashing the ~70 MB binary twice on every
      // launch, synchronously, before the window opens.
      if (recordedSha256 && Math.abs(destinationStat.mtimeMs - sourceStat.mtimeMs) < 1) {
        chmodSync(destinationPath, 0o755);
        return { staged: false, sha256: recordedSha256 };
      }
      const destinationSha256 = fileSha256(destinationPath);
      if (destinationSha256 === fileSha256(sourcePath)) {
        chmodSync(destinationPath, 0o755);
        // Copies staged before mtimes were carried over qualify for the fast
        // path from the next launch on.
        copySourceTimes(destinationPath, sourceStat);
        return { staged: false, sha256: destinationSha256 };
      }
    }
  } catch {
    // Missing/stale destination is refreshed below.
  }

  mkdirSync(dirname(destinationPath), { recursive: true });
  const tempPath = `${destinationPath}.${process.pid}.tmp`;
  rmSync(tempPath, { force: true });
  copyFileSync(sourcePath, tempPath);
  chmodSync(tempPath, 0o755);
  copySourceTimes(tempPath, sourceStat);
  rmSync(destinationPath, { force: true });
  renameSync(tempPath, destinationPath);
  return { staged: true, sha256: tryFileSha256(destinationPath) };
}

function copySourceTimes(path: string, sourceStat: Stats): void {
  // Seconds keep sub-millisecond precision; Stats' Date fields are rounded.
  utimesSync(path, sourceStat.atimeMs / 1000, sourceStat.mtimeMs / 1000);
}

function fileSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function tryFileSha256(path: string): string | null {
  try {
    return fileSha256(path);
  } catch {
    return null;
  }
}

function targetVersion(options: EnsureRuntimeOptions): string {
  return runtimeTargetVersion(options);
}

function embeddedValue(value: string): string {
  return value.startsWith('__CAIRNLY_') && value.endsWith('__') ? '' : value;
}

function envValue(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (value && value.trim()) return value;
  }
  return '';
}

function runtimeEnv(options: EnsureRuntimeOptions): NodeJS.ProcessEnv {
  const variant = effectiveVariant(options);
  return {
    ...process.env,
    VERSION: targetVersion(options),
    ...runtimeInstanceEnv(options),
    CAIRNLY_VARIANT: variant.variant,
    CAIRNLY_RUNTIME_COMMAND: variant.runtimeCommand,
    CHANNEL: options.channel ?? variant.electronUpdateChannel,
  };
}

function runExecaSync(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs: number },
): { status: number | null; stdout: string; stderr: string; error?: Error } {
  try {
    const result = execa.sync(command, args, {
      env: options.env,
      timeout: options.timeoutMs,
      reject: false,
      stripFinalNewline: false,
    });
    return {
      status: result.exitCode,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  } catch (error) {
    const execaError = error as Error & {
      exitCode?: number;
      stdout?: string;
      stderr?: string;
    };
    return {
      status: execaError.exitCode ?? null,
      stdout: execaError.stdout ?? '',
      stderr: execaError.stderr ?? '',
      error: execaError,
    };
  }
}

/**
 * Runs a command with `spawn`, to avoid blocking the main thread. Streams
 * stdout lines back through the bootstrap event system so the renderer can
 * show live install progress (e.g. uv's "Resolved 47 packages").
 */
async function runCommandAsync(
  command: string,
  args: string[],
  options: EnsureRuntimeOptions,
  env: NodeJS.ProcessEnv,
  timeoutMs = 300_000,
): Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }> {
  // Test hook: delegate to the synchronous test stub (tests don't need async)
  if (options.testHooks?.runSync) {
    return options.testHooks.runSync(command, args, { env, timeoutMs });
  }
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      // Stream the last meaningful line to the bootstrap event handler
      const lines = chunk.trim().split('\n');
      const lastLine = lines[lines.length - 1]?.trim();
      if (lastLine) {
        emit(options, 'installing_runtime', lastLine);
      }
    });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => resolve({ status: null, stdout, stderr, error }));
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

function probeRuntimeVersion(runtimeBinary: string, env?: NodeJS.ProcessEnv): string | null {
  if (!existsSync(runtimeBinary)) return null;
  const result = runExecaSync(runtimeBinary, ['--version'], { env, timeoutMs: 15_000 });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim() || null;
}

function versionMatches(installed: string | null, options: EnsureRuntimeOptions): boolean {
  if (!installed) return false;
  const required = options.requiredRuntimeVersion;
  if (required && installed !== required) return false;
  // Runtime ranges will become important once component versions decouple.
  // Until semver ranges are fully wired into manifests, an explicit range is
  // treated as advisory and exact requiredRuntimeVersion remains authoritative.
  return true;
}

function uvInstallDir(options: EnsureRuntimeOptions): string {
  return join(runtimeInstallRoot(options), 'uv');
}

function uvBinaryInInstallDir(options: EnsureRuntimeOptions): string {
  return join(uvInstallDir(options), process.platform === 'win32' ? 'uv.exe' : 'uv');
}

function uvInstallScriptPath(options: EnsureRuntimeOptions, uvVersion: string): string {
  return join(runtimeInstallRoot(options), 'cache', `uv-installer-${uvVersion}.${process.platform === 'win32' ? 'ps1' : 'sh'}`);
}

/** Parse `uv 0.x.y (...)` output to extract version string. */
export function getUvVersion(binary: string): string | null {
  const result = runExecaSync(binary, ['--version'], { timeoutMs: 10_000 });
  if (result.error || result.status !== 0) return null;
  const match = result.stdout.match(/(\d+\.\d+\.\d+)/);
  return match?.[1] ?? null;
}

/** Compare two version strings using semver-compatible ordering. */
export function isUvVersionSufficient(actual: string, required: string): boolean {
  return isSemverLikeGte(actual, required);
}

function uvSupportsManagedPython(binary: string): boolean {
  const result = runExecaSync(binary, ['tool', 'install', '--help'], { timeoutMs: 10_000 });
  if (result.error || result.status !== 0) return false;
  return `${result.stdout}\n${result.stderr}`.includes(MANAGED_PYTHON_FLAG);
}

function isUvCandidateUsable(binary: string, requiredVersion: string): boolean {
  const version = getUvVersion(binary);
  return Boolean(version && isUvVersionSufficient(version, requiredVersion) && uvSupportsManagedPython(binary));
}

function findUvBinary(options: EnsureRuntimeOptions): string | null {
  const requiredVersion = options.uvVersion || DEFAULT_UV_VERSION;

  const explicit = process.env.UV_BIN;
  if (explicit && existsSync(explicit)) {
    if (isUvCandidateUsable(explicit, requiredVersion)) return explicit;
    // Explicit binary exists but version is too old — fall through
  }

  // Prefer the runtime-home `toolchain/lib/` aggregator (populated by
  // `ArtifactDownloader` + `rebuildLibAggregator`). When the desktop
  // ships the inventory-driven install pipeline, the canonical uv lives
  // under `${CAIRNLY_RUNTIME_HOME}/toolchain/lib/uv` (a symlink into versions/). The
  // legacy install dir remains as a fallback so existing installs keep
  // working without forcing a re-download on first launch after upgrade.
  const runtimeHome = process.env.CAIRNLY_RUNTIME_HOME;
  if (runtimeHome) {
    for (const aggregated of [
      join(runtimeHome, 'toolchain', 'lib', process.platform === 'win32' ? 'uv.exe' : 'uv'),
      join(runtimeHome, 'lib', process.platform === 'win32' ? 'uv.exe' : 'uv'),
    ]) {
      if (existsSync(aggregated) && isUvCandidateUsable(aggregated, requiredVersion)) {
        return aggregated;
      }
    }
  }

  const managed = uvBinaryInInstallDir(options);
  if (existsSync(managed)) {
    if (isUvCandidateUsable(managed, requiredVersion)) return managed;
    // Managed binary exists but version is too old — fall through
  }

  // Intentionally NO system-PATH (`spawnSync('uv', …)`) fallback here.
  // We own uv via {@link runtime-home.rebuildLibAggregator} for the desktop
  // and via `${runtimeRoot}/uv/uv` for cli/vscode. A user-installed uv on
  // PATH (homebrew, system pkg, manual install) is intentionally ignored to
  // keep the version + behaviour consistent across machines.
  return null;
}

function uvInstallerUrl(options: EnsureRuntimeOptions, uvVersion: string): string {
  if (options.uvInstallUrl) return options.uvInstallUrl;
  if (process.env.UV_INSTALL_URL) return process.env.UV_INSTALL_URL;
  return process.platform === 'win32'
    ? `https://astral.sh/uv/${uvVersion}/install.ps1`
    : `https://astral.sh/uv/${uvVersion}/install.sh`;
}

async function downloadText(url: string, options: EnsureRuntimeOptions): Promise<string> {
  if (options.testHooks?.downloadText) return options.testHooks.downloadText(url);
  // External installer download: never attach runtime credentials.
  const response = await httpResponse(url, {
    retry: 0,
    timeout: false,
    throwHttpErrors: false,
    // Use the embedder transport for corporate trust and proxy support.
    ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`Failed to download uv installer: ${response.status} ${response.statusText}`);
  }
  return response.text();
}

function writeFileAtomic(path: string, contents: string, mode?: number): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, contents, 'utf-8');
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

async function ensureUvInstalled(options: EnsureRuntimeOptions): Promise<string> {
  const existing = findUvBinary(options);
  if (existing) return existing;

  const uvVersion = options.uvVersion || process.env.UV_VERSION || DEFAULT_UV_VERSION;
  const url = uvInstallerUrl(options, uvVersion);
  emit(options, 'installing_bootstrap', `Downloading uv ${uvVersion}`, { url });

  const root = runtimeInstallRoot(options);
  const installerPath = uvInstallScriptPath(options, uvVersion);
  mkdirSync(dirname(installerPath), { recursive: true });
  mkdirSync(uvInstallDir(options), { recursive: true });

  try {
    writeFileAtomic(installerPath, await downloadText(url, options), process.platform === 'win32' ? undefined : 0o755);
  } catch (error) {
    throw new RuntimeInstallError(
      'network',
      `Failed to download uv installer from ${url}`,
      'Check your internet connection and firewall settings. If behind a proxy, set the HTTPS_PROXY environment variable.',
      error instanceof Error ? error : undefined,
    );
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    UV_UNMANAGED_INSTALL: uvInstallDir(options),
    UV_NO_MODIFY_PATH: '1',
  };
  const command = process.platform === 'win32' ? 'powershell.exe' : 'sh';
  const args = process.platform === 'win32'
    ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installerPath]
    : [installerPath];
  const result = await runCommandAsync(command, args, options, env);
  if (result.error) {
    const isEnoent = (result.error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new RuntimeInstallError(
      isEnoent ? 'missing_shell' : 'unknown',
      `Failed to run uv installer: ${result.error.message}`,
      isEnoent
        ? `The shell "${command}" was not found. Ensure it is installed and in your PATH.`
        : 'An unexpected error occurred running the uv installer. Check system logs for details.',
      result.error,
    );
  }
  if (result.status !== 0) {
    throw new RuntimeInstallError(
      'uv_install_failed',
      result.stderr.trim() || result.stdout.trim() || 'uv installer failed.',
      'The uv package manager could not be installed. Try running the installer manually: https://docs.astral.sh/uv/',
    );
  }

  const uvBin = uvBinaryInInstallDir(options);
  if (!existsSync(uvBin) && !options.testHooks?.runSync) {
    throw new RuntimeInstallError(
      'uv_install_failed',
      `uv installer completed but binary was not found at ${uvBin}`,
      'The uv binary was not found after installation. Check disk space and file permissions.',
    );
  }
  if (existsSync(uvBin) && !uvSupportsManagedPython(uvBin)) {
    throw new RuntimeInstallError(
      'uv_install_failed',
      `uv installer completed but ${uvBin} does not support ${MANAGED_PYTHON_FLAG}.`,
      `The uv package manager could not support managed Python installs. Try re-running setup so it can fetch uv ${uvVersion}.`,
    );
  }
  const installedVersion = existsSync(uvBin) ? getUvVersion(uvBin) : null;
  if (installedVersion && !isUvVersionSufficient(installedVersion, uvVersion)) {
    throw new RuntimeInstallError(
      'uv_install_failed',
      `uv installer completed with ${installedVersion}, but ${uvVersion} is required.`,
      `The uv package manager did not install the pinned ${uvVersion} release. Try re-running setup.`,
    );
  }
  mkdirSync(root, { recursive: true });
  return uvBin;
}

/** The user's IANA timezone name, explicitly overridden or detected locally. */
export function runtimeUserTimeZone(): string {
  const explicit = process.env.RUNTIME_USER_TIMEZONE?.trim();
  if (explicit) return explicit;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

/** Remove obsolete install configs now that runtime artifacts are self-contained. */
export function removeRuntimeInstallConfigs(
  options: Pick<EnsureRuntimeOptions, 'variant' | 'clientVersion' | 'requiredRuntimeVersion'>,
): boolean {
  const root = runtimeInstallRoot(options);
  const paths = [
    join(root, 'config.json'),
    join(runtimeVersionDir(options), 'config.json'),
  ];

  let removed = false;
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      rmSync(path, { force: true });
      removed = true;
    } catch {
      // Cleanup is best-effort; stale files are no longer consumed by runtime.
    }
  }
  return removed;
}

function installDirs(options: EnsureRuntimeOptions): {
  root: string;
  binDir: string;
  toolBinDir: string;
  toolDir: string;
  cacheDir: string;
  pythonDir: string;
} {
  const root = runtimeInstallRoot(options);
  return {
    root,
    binDir: join(root, 'bin'),
    toolBinDir: join(root, 'tools', 'bin'),
    toolDir: join(root, 'tools'),
    cacheDir: join(root, 'cache', 'uv'),
    pythonDir: join(root, 'python'),
  };
}

function pypiIndexUrl(): string {
  return envValue(
    process.env.CAIRNLY_PYPI_INDEX_URL,
    process.env.PYPI_INDEX_URL,
    DEFAULT_PYPI_INDEX_URL,
  );
}

function pypiExtraIndexUrl(): string {
  return envValue(
    process.env.CAIRNLY_RUNTIME_PYPI_INDEX_URL,
    embeddedValue(EMBEDDED_RUNTIME_PYPI_INDEX_URL),
    process.env.CAIRNLY_PYPI_EXTRA_INDEX_URL,
    process.env.PYPI_EXTRA_INDEX_URL,
    process.env.UV_EXTRA_INDEX_URL,
    embeddedValue(EMBEDDED_PYPI_EXTRA_INDEX_URL),
  );
}

function uvIndexStrategy(): string {
  return envValue(process.env.UV_INDEX_STRATEGY, DEFAULT_UV_INDEX_STRATEGY);
}

export { runtimeConstraintsFile };

export function writeRuntimeLauncher(options: EnsureRuntimeOptions): void {
  const variant = effectiveVariant(options);
  const dirs = installDirs(options);
  mkdirSync(dirs.binDir, { recursive: true });
  writeFileAtomic(join(dirs.root, 'current-version'), `${targetVersion(options)}\n`);

  if (process.platform === 'win32') {
    writeFileAtomic(
      join(dirs.binDir, `${variant.runtimeCommand}.cmd`),
      [
        '@echo off',
        'set ROOT=%CAIRNLY_RUNTIME_HOME%',
        `if "%ROOT%"=="" set ROOT=${dirs.root}`,
        '"%ROOT%\\tools\\bin\\cairnly-local-runtime.exe" %*',
        'exit /b %ERRORLEVEL%',
        '',
      ].join('\r\n'),
    );
    return;
  }

  writeFileAtomic(
    join(dirs.binDir, variant.runtimeCommand),
    [
      '#!/usr/bin/env sh',
      'set -eu',
      `ROOT="\${CAIRNLY_RUNTIME_HOME:-${dirs.root}}"`,
      'exec "$ROOT/tools/bin/cairnly-local-runtime" "$@"',
      '',
    ].join('\n'),
    0o755,
  );
}

async function installRuntimeTool(options: EnsureRuntimeOptions, uvBin: string): Promise<void> {
  const dirs = installDirs(options);
  for (const dir of [dirs.root, dirs.binDir, dirs.toolBinDir, dirs.toolDir, dirs.cacheDir, dirs.pythonDir]) {
    mkdirSync(dir, { recursive: true });
  }

  const indexUrl = pypiIndexUrl();
  if (!indexUrl) throw new Error('PyPI index URL is not configured.');

  const env: NodeJS.ProcessEnv = {
    ...runtimeEnv(options),
    UV_TOOL_DIR: dirs.toolDir,
    UV_TOOL_BIN_DIR: dirs.toolBinDir,
    UV_CACHE_DIR: dirs.cacheDir,
    UV_PYTHON_INSTALL_DIR: dirs.pythonDir,
    UV_INDEX_URL: indexUrl,
    UV_INDEX_STRATEGY: uvIndexStrategy(),
  };
  const extraIndexUrl = pypiExtraIndexUrl();
  if (extraIndexUrl && extraIndexUrl !== 'null') env.UV_EXTRA_INDEX_URL = extraIndexUrl;

  const args = [
    'tool',
    'install',
    `cairnly-local-runtime==${targetVersion(options)}`,
    '--python',
    options.pythonVersion || process.env.PYTHON_VERSION || DEFAULT_PYTHON_VERSION,
    '--managed-python',
    '--force',
  ];
  const constraintsFile = runtimeConstraintsFile();
  if (constraintsFile) {
    args.push('--constraint', constraintsFile);
  }

  emit(options, 'installing_runtime', `Installing runtime ${targetVersion(options)}`);
  const result = await runCommandAsync(uvBin, args, options, env);
  if (result.error) {
    throw new RuntimeInstallError(
      'runtime_install_failed',
      `Runtime install command failed: ${result.error.message}`,
      'The Python runtime could not be installed. Check network connectivity and disk space.',
      result.error,
    );
  }
  if (result.status !== 0) {
    const stderr = result.stderr.trim();
    const isNetworkIssue = stderr.includes('ConnectionError') || stderr.includes('CERTIFICATE_VERIFY_FAILED') || stderr.includes('Could not connect');
    const isManagedPythonError = stderr.includes("unexpected argument '--managed-python'") || stderr.includes('--managed-python');
    throw new RuntimeInstallError(
      isManagedPythonError ? 'uv_install_failed'
        : isNetworkIssue ? 'network'
        : 'runtime_install_failed',
      stderr || result.stdout.trim() || 'uv tool install failed.',
      isManagedPythonError
        ? 'Your uv version does not support managed Python installs. Re-run setup so Cairnly can refresh its managed uv.'
        : isNetworkIssue
          ? 'Failed to download runtime packages. Check your internet connection and proxy settings.'
          : 'Runtime installation failed. Check disk space and try again.',
    );
  }
}

export function runtimeBootstrapOptions(options: EnsureRuntimeOptions): RuntimeBootstrapOptions {
  const packagedRuntime = resolveRuntimeBinary({
    command: effectiveVariant(options).runtimeCommand,
    packageRoot: options.runtimeBinaryPackageRoot,
    resourceRoot: options.runtimeBinaryResourceRoot,
    env: {},
  });
  const installCapabilities = runtimeBinaryInstallCapabilities(
    packagedRuntime.manifest,
    packagedRuntime.manifestEntry,
  );
  const pathOptions = {
    ...options,
    platformKey: packagedRuntime.platformKey,
  };
  const packagedRuntimeBinary = packagedRuntime.source === 'package' && packagedRuntime.exists
    ? packagedRuntime.path
    : null;
  const stagedPackagedBinary = options.packagedRuntimeRequired
    ? stagedPackagedRuntimeBinaryPath(packagedRuntime.path, packagedRuntime.platformKey, pathOptions)
    : null;
  const selectedRuntimeBinary = options.packagedRuntimeRequired
    ? stagedPackagedBinary!
    : packagedRuntimeBinary ?? runtimeExecutablePath(options);
  // Pin the packaged launcher's first-run install to a versioned dir while
  // keeping uv's wheel cache shared under the channel runtime root. Caller
  // supplied env wins (spread last) for tests/overrides.
  const runtimeBinaryEnv: NodeJS.ProcessEnv | undefined = packagedRuntimeBinary || options.packagedRuntimeRequired
    ? {
        ...runtimeInstanceEnv(pathOptions),
        [packagedRuntimeInstallDirEnvKey()]: packagedRuntimeInstallDir(pathOptions),
        UV_CACHE_DIR: packagedRuntimeCacheDir(pathOptions),
        ...options.runtimeBinaryEnv,
      }
    : options.runtimeBinaryEnv;
  const packagedFailure = (reason: string, cause?: Error) => new RuntimeInstallError(
    'runtime_install_failed',
    `${reason} Reinstall Cairnly Desktop to restore the packaged runtime.`,
    'The packaged runtime could not be used. Reinstall Cairnly Desktop or install the latest desktop update.',
    cause,
  );
  let packagedRuntimeStaged = false;
  const ensurePackagedRuntimeStaged = (trigger: 'prepare' | 'command'): void => {
    if (!options.packagedRuntimeRequired || !stagedPackagedBinary) return;
    if (!packagedRuntime.exists) {
      writePackagedRuntimeArtifactRecord(options, {
        platformKey: packagedRuntime.platformKey,
        state: 'missing',
        sourcePath: packagedRuntime.path,
        stagedPath: stagedPackagedBinary,
        sha256: null,
        stagedAt: null,
        failureReason: `Packaged runtime binary is missing at ${packagedRuntime.path}.`,
      });
      throw packagedFailure(`Packaged runtime binary is missing at ${packagedRuntime.path}.`);
    }
    if (packagedRuntimeStaged && existsSync(stagedPackagedBinary)) return;

    const previous = readPackagedRuntimeArtifactRecord(options);
    const recordedSha256 = previous?.state === 'staged'
      && previous.stagedPath === stagedPackagedBinary
      && previous.sourcePath === packagedRuntime.path
      && typeof previous.sha256 === 'string'
      ? previous.sha256
      : null;
    const { staged, sha256 } = stagePackagedRuntimeBinary(packagedRuntime.path, stagedPackagedBinary, recordedSha256);
    packagedRuntimeStaged = true;
    const stagedAt = new Date().toISOString();
    writePackagedRuntimeArtifactRecord(options, {
      platformKey: packagedRuntime.platformKey,
      state: 'staged',
      sourcePath: packagedRuntime.path,
      stagedPath: stagedPackagedBinary,
      sha256,
      stagedAt,
      failureReason: null,
    });
    emit(options, 'verifying_packaged_runtime', 'Packaged runtime staged', {
      source: packagedRuntime.source,
      artifactPath: packagedRuntime.path,
      runtimeBinary: stagedPackagedBinary,
      platformKey: packagedRuntime.platformKey,
      staged,
      trigger,
    });
  };
  const prepareRuntimeMetadata = (): void => {
    emit(options, 'configuring_runtime', 'Preparing runtime metadata', {
      runtimeRoot: runtimeVersionDir(options),
      expectedRuntimeVersion: targetVersion(options),
      expectedRuntimeVariant: effectiveVariant(options).variant,
    });
    writeRuntimeRegistryRecord(pathOptions);
    removeRuntimeInstallConfigs(options);
  };
  const bootstrapOptions: RuntimeBootstrapOptions = {
    // Prefer the packaged PyApp launcher; otherwise spawn the uv tool .exe
    // directly (not the .cmd alias) so the Windows daemon detach works.
    runtimeBinary: selectedRuntimeBinary,
    scopeUserId: options.scopeUserId,
    runtimeBinaryPackageRoot: options.runtimeBinaryPackageRoot,
    runtimeBinaryResourceRoot: options.runtimeBinaryResourceRoot,
    runtimeBinaryEnv,
    offlineRuntimeBundle: installCapabilities.offline,
    bundledDependencyGroups: installCapabilities.bundledDependencyGroups,
    expectedRuntimeVersion: targetVersion(options),
    expectedRuntimeVariant: effectiveVariant(options).variant,
    onBootstrapEvent: options.onProgress,
    prepareRuntimeMetadata: Boolean(packagedRuntimeBinary || options.packagedRuntimeRequired)
      ? prepareRuntimeMetadata
      : undefined,
    prepareRuntimeBinary: options.packagedRuntimeRequired && stagedPackagedBinary
      ? () => ensurePackagedRuntimeStaged('command')
      : undefined,
    prepareRuntime: async () => {
      // Installation is a launcher prerequisite. Daemon decisions belong to the CLI.
      if (!options.packagedRuntimeRequired && !packagedRuntimeBinary) {
        await ensureRuntimeInstalled(options);
      }
      emit(options, 'runtime_bootstrapping', 'Bootstrapping runtime', {
        source: options.packagedRuntimeRequired ? 'packaged-required' : packagedRuntimeBinary ? 'packaged' : 'uv-managed',
        runtimeBinary: selectedRuntimeBinary,
        packagedRuntimeBinary: packagedRuntime.path,
        platformKey: packagedRuntime.platformKey,
        expectedRuntimeVersion: targetVersion(options),
        pyappInstallDir: packagedRuntimeInstallDir(pathOptions),
      });
      if (options.packagedRuntimeRequired || packagedRuntimeBinary) {
        emit(options, 'verifying_packaged_runtime', 'Verifying packaged runtime', {
          source: packagedRuntime.source,
          runtimeBinary: packagedRuntime.path,
          platformKey: packagedRuntime.platformKey,
          exists: packagedRuntime.exists,
          expectedRuntimeVersion: targetVersion(options),
        });
      }
      ensurePackagedRuntimeStaged('prepare');
      prepareRuntimeMetadata();
      return false;
    },

  };
  if (options.packagedRuntimeRequired) {
    bootstrapOptions.repairRuntime = (reason) => {
      throw packagedFailure(
        `Packaged runtime ${reason === 'version_mismatch' ? 'version does not match this desktop build.' : 'failed to start.'}`,
      );
    };
  } else if (!packagedRuntimeBinary) {
    bootstrapOptions.repairRuntime = async (reason) => {
      await ensureRuntimeInstalled(
        options,
        reason === 'broken' || reason === 'version_mismatch' || reason === 'fresh_install',
      );
    };
  }
  return bootstrapOptions;
}

export async function ensureRuntimeInstalled(options: EnsureRuntimeOptions, force = false): Promise<RuntimeInstallResult> {
  const runtimeBinary = runtimeExecutablePath(options);
  emit(options, 'checking_runtime', 'Checking local runtime', { runtimeBinary });
  const currentVersion = probeRuntimeVersion(runtimeBinary, runtimeEnv(options));
  if (!force && versionMatches(currentVersion, options)) {
    writeRuntimeLauncher(options);
    removeRuntimeInstallConfigs(options);
    return {
      installed: false,
      runtimeBinary,
      version: currentVersion,
    };
  }

  emit(options, 'installing_bootstrap', 'Installing runtime bootstrap dependencies');

  // Backup existing install dirs so a failed install (same-version repair,
  // transient network error) doesn't destroy the previous working runtime.
  const dirs = installDirs(options);
  const backups: Array<{ original: string; backup: string }> = [];
  for (const dir of [dirs.toolDir]) {
    const backup = `${dir}.bak`;
    try { rmSync(backup, { recursive: true, force: true }); } catch { /* ignore */ }
    if (existsSync(dir)) {
      try { renameSync(dir, backup); backups.push({ original: dir, backup }); } catch { /* ignore */ }
    }
  }

  let installedVersion: string | null = null;

  // Back up the current-version pointer so a failed install doesn't leave
  // the launcher pointing at an unverified/broken runtime version.
  const currentVersionFile = join(dirs.root, 'current-version');
  let previousVersionContent: string | null = null;
  try {
    if (existsSync(currentVersionFile)) {
      previousVersionContent = readFileSync(currentVersionFile, 'utf-8');
    }
  } catch { /* if we can't read it, we can't restore it — proceed anyway */ }

  try {
    const uvBin = await ensureUvInstalled(options);
    await installRuntimeTool(options, uvBin);
    emit(options, 'installing_runtime', 'Writing runtime launcher metadata');
    writeRuntimeLauncher(options);
    removeRuntimeInstallConfigs(options);

    // Verify the installed binary runs the required version BEFORE removing backups.
    // A bad/wrong-version runtime should trigger backup restoration.
    installedVersion = probeRuntimeVersion(runtimeBinary, runtimeEnv(options));
    if (!versionMatches(installedVersion, options)) {
      throw new RuntimeInstallError(
        'version_mismatch',
        `Installed runtime version (${installedVersion ?? 'unknown'}) did not match the required version (${targetVersion(options)}).`,
        'Try running the setup again. If the problem persists, check that no other uv environment is interfering.',
      );
    }

    // Fully verified — safe to remove backups
    for (const { backup } of backups) {
      try { rmSync(backup, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  } catch (error) {
    // Restore current-version so the launcher points back at the old runtime
    if (previousVersionContent !== null) {
      try { writeFileAtomic(currentVersionFile, previousVersionContent); } catch { /* best effort */ }
    }
    // Restore backups so the previous working runtime is preserved
    for (const { original, backup } of backups) {
      try { rmSync(original, { recursive: true, force: true }); } catch { /* ignore */ }
      try { renameSync(backup, original); } catch { /* ignore */ }
    }
    emit(options, 'runtime_install_failed', 'Runtime installation failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  return {
    installed: true,
    runtimeBinary,
    version: installedVersion,
  };
}

/**
 * For the packaged-runtime flow: if the host platform's binary isn't bundled
 * (cli/vscode ship the manifest only), download it from the manifest's public
 * URL, verify it, and stage it under the runtime install root so the resolver
 * finds it. Returns the staged cache directory to use as `runtimeBinaryResourceRoot`,
 * or null when nothing was downloaded — the binary is already present (desktop
 * bundles its own), the flow isn't packaged, or the manifest carries no
 * download URL (then the existing "packaged runtime missing" error surfaces).
 */
export async function ensurePackagedRuntimeBinaryResourceRoot(
  options: EnsureRuntimeOptions,
): Promise<string | null> {
  if (!options.packagedRuntimeRequired) return null;

  const resolved = resolveRuntimeBinary({
    command: effectiveVariant(options).runtimeCommand,
    packageRoot: options.runtimeBinaryPackageRoot,
    resourceRoot: options.runtimeBinaryResourceRoot,
    env: {},
  });
  if (resolved.exists) return null;

  const download = await resolveRuntimeBinaryDownloadEntry({
    manifest: resolved.manifest,
    platformKey: resolved.platformKey,
    requiredRuntimeVersion: targetVersion(options),
    fetchImpl: options.fetchImpl,
  });
  if (!download) return null;
  const { entry } = download;

  const version = download.manifest.runtimeVersion ?? targetVersion(options);
  const cacheRoot = join(runtimeInstallRoot(options), 'runtime-bin-cache', version);
  const cacheBinDir = join(cacheRoot, RUNTIME_BINARY_DIR_NAME);
  const cacheBinPath = join(cacheBinDir, entry.path);

  const cacheStat = await stat(cacheBinPath).catch(() => null);
  const cached = cacheStat?.isFile() === true
    && typeof entry.size === 'number'
    && cacheStat.size === entry.size;
  if (!cached) {
    emit(options, 'installing_bootstrap', `Downloading runtime binary for ${resolved.platformKey}`, {
      platformKey: resolved.platformKey,
      url: entry.url,
    });
    await downloadRuntimeBinary({
      url: entry.url,
      sha256: entry.sha256,
      size: entry.size,
      destPath: cacheBinPath,
      fetchImpl: options.fetchImpl,
    });
  }
  // Mirror the manifest next to the cached binary so resolveRuntimeBinary picks
  // it up via the cache as a resource root.
  await mkdir(cacheBinDir, { recursive: true });
  await writeFile(
    join(cacheBinDir, RUNTIME_BINARY_MANIFEST_NAME),
    `${JSON.stringify(download.manifest, null, 2)}\n`,
    'utf8',
  );
  return cacheRoot;
}

export async function ensureRuntimeReady(options: EnsureRuntimeOptions): Promise<RuntimeReadyResult> {
  if (options.packagedRuntimeRequired) {
    const { createLocalRuntimeCliAdapter } = await import('./runtime-cli.js');
    const bootstrapOptions = runtimeBootstrapOptions(options);
    const adapter = createLocalRuntimeCliAdapter(
      {
        ...bootstrapOptions,
        fetchImpl: options.fetchImpl,
      },
      options.testHooks ? { runSync: options.testHooks.runSync } : {},
    );
    const runtimeUrl = await adapter.ensureReady();
    return {
      installed: false,
      runtimeBinary: bootstrapOptions.runtimeBinary ?? runtimeExecutablePath(options),
      version: bootstrapOptions.expectedRuntimeVersion ?? null,
      runtimeUrl,
      authToken: adapter.authToken(),
    };
  }

  const install = await ensureRuntimeInstalled(options);
  emit(options, 'starting_runtime', 'Starting local runtime');
  const { createLocalRuntimeCliAdapter } = await import('./runtime-cli.js');
  const adapter = createLocalRuntimeCliAdapter({
    runtimeBinary: install.runtimeBinary,
    scopeUserId: options.scopeUserId,
    fetchImpl: options.fetchImpl,
  });
  const runtimeUrl = await adapter.ensureReady();
  emit(options, 'runtime_ready', 'Runtime is ready', { runtimeUrl });
  return {
    ...install,
    runtimeUrl,
    authToken: adapter.authToken(),
  };
}
