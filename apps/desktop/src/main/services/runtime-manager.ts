import { open, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  legacyRuntimeInstallRoot,
  runtimeInstallRoot,
  runtimeInstanceIdHashFromSegments,
  runtimeLogRoot,
  runtimeRegistryInstancesDir,
  variant,
} from 'cairnly-runtime-bindings/node';
import type {
  LaunchLogFile,
  RuntimeManagerElectronLogReadResult,
  RuntimeManagerInstance,
  RuntimeManagerLazyDependency,
  RuntimeManagerLogFile,
  RuntimeManagerLogKind,
  RuntimeManagerLogReadResult,
  RuntimeManagerOverview,
} from '../../shared/runtime-manager-types.js';
import { desktopHttp } from '../net/desktop-fetch.js';
import { archiveStartedAt, DESKTOP_LOG_FILE_NAME, isDesktopLogFileName } from '../app/log-files.js';

const LOG_READ_LIMIT_BYTES = 512 * 1024;
const HEALTH_TIMEOUT_MS = 1_000;
const RUNTIME_LOG_FILES: Record<RuntimeManagerLogKind, string> = {
  runtime: 'runtime.log',
  onboarding: 'setup.ndjson',
  server: 'server.log',
  access: 'access.log',
  lazy: 'lazy-install.ndjson',
};
/** The runtime's own logs kept one file per start; every feature log is too. */
const PER_START_RUNTIME_LOGS: ReadonlySet<RuntimeManagerLogKind> = new Set(['runtime', 'server', 'access']);
/** Names the runtime's own logs had before; never listed as a feature's log. */
const LEGACY_RUNTIME_LOG_NAMES = new Set(['onboarding.log']);
/** Enough of a launch log to find its first entry and the launch line's version. */
const LAUNCH_LOG_HEAD_BYTES = 4 * 1024;
const LAUNCH_VERSION = /\[main\] launch \{[^\n]*?\bversion: '([^']+)'/;
const RUNTIME_START_VERSION = /Runtime starting[^\n]*?\bversion=(\S+)/;
// Per-group lazy state files written by the runtime bootstrap: `lazy-<group>.json`
// (excludes the lazy-install NDJSON log).
const LAZY_STATE_FILE_RE = /^lazy-(.+)\.json$/;

type RuntimeLock = {
  pid?: unknown;
  port?: unknown;
  version?: unknown;
  started_at?: unknown;
  client_id?: unknown;
  client_uid_hash?: unknown;
  runtime_instance_id?: unknown;
  platform_key?: unknown;
};

type RuntimeHealth = {
  ok?: unknown;
  pid?: unknown;
  version?: unknown;
  uptime?: unknown;
};

type RuntimeRegistryRecord = {
  schemaVersion?: unknown;
  instanceId?: unknown;
  runtimeVersion?: unknown;
  client?: unknown;
  scope?: unknown;
  paths?: unknown;
};

type RuntimeRegistryPaths = {
  logDir?: unknown;
  instanceDir?: unknown;
  lockPath?: unknown;
  pyappDir?: unknown;
};

export function runtimeManagerRoot(): string {
  return runtimeInstallRoot({ variant });
}

export async function listRuntimeInstances(): Promise<RuntimeManagerOverview> {
  const runtimeHome = runtimeManagerRoot();
  const instancesRoot = join(runtimeHome, 'instances');
  const instances: RuntimeManagerInstance[] = [];
  const seen = new Set<string>();

  const registryRoot = runtimeRegistryInstancesDir({ variant });
  await collectRegistryRuntimeInstances(registryRoot, instances, seen);
  await collectRegistryRuntimeInstances(join(runtimeHome, 'registry'), instances, seen);
  await collectFlatRuntimeInstances(instancesRoot, instances, seen);
  await collectNestedRuntimeInstances(instancesRoot, instances, seen);
  await collectLegacyRuntimeInstances(runtimeHome, instances, seen);
  const legacyRuntimeHome = legacyRuntimeInstallRoot({ variant });
  if (!process.env.CAIRNLY_RUNTIME_HOME && legacyRuntimeHome !== runtimeHome) {
    await collectLegacyRuntimeInstances(legacyRuntimeHome, instances, seen);
  }

  instances.sort((left, right) => {
    if (left.status !== right.status) {
      if (left.status === 'running') return -1;
      if (right.status === 'running') return 1;
    }
    return left.id.localeCompare(right.id);
  });

  return {
    runtimeHome,
    scannedAt: Date.now(),
    activeCount: instances.filter((instance) => instance.status === 'running').length,
    instances,
  };
}

async function collectRegistryRuntimeInstances(
  registryInstancesRoot: string,
  instances: RuntimeManagerInstance[],
  seen: Set<string>,
): Promise<void> {
  for (const file of await readJsonFileNames(registryInstancesRoot)) {
    const record = await readRuntimeRegistryRecord(join(registryInstancesRoot, file));
    if (!record) continue;

    const id = record.instanceId;
    if (seen.has(id)) continue;
    const instance = await inspectRuntimeInstance({
      id,
      version: record.runtimeVersion,
      client: record.client,
      scope: record.scope,
      dir: record.paths.instanceDir,
      logsDir: record.paths.logDir,
      lockPath: record.paths.lockPath,
      pyappDir: record.paths.pyappDir,
    });
    if (instance && !hasSeenRuntimeInstance(seen, instance)) {
      markRuntimeInstanceSeen(seen, instance);
      instances.push(instance);
    }
  }
}

async function collectFlatRuntimeInstances(
  instancesRoot: string,
  instances: RuntimeManagerInstance[],
  seen: Set<string>,
): Promise<void> {
  for (const instanceId of await readDirectoryNames(instancesRoot)) {
    const instanceDir = join(instancesRoot, instanceId);
    const lockPath = join(instanceDir, 'runtime.lock');
    const lock = await readRuntimeLock(lockPath);
    const version = typeof lock?.version === 'string' ? lock.version : 'unknown';
    const client = typeof lock?.client_id === 'string' ? lock.client_id : 'unknown';
    const instance = await inspectRuntimeInstance({
      id: instanceId,
      version,
      client,
      scope: 'default',
      dir: instanceDir,
      logsDir: join(runtimeLogRoot({ variant }), 'runtime', instanceId),
      lockPath,
    });
    if (instance && !hasSeenRuntimeInstance(seen, instance)) {
      markRuntimeInstanceSeen(seen, instance);
      instances.push(instance);
    }
  }
}

async function collectNestedRuntimeInstances(
  instancesRoot: string,
  instances: RuntimeManagerInstance[],
  seen: Set<string>,
): Promise<void> {
  for (const version of await readDirectoryNames(instancesRoot)) {
    const versionDir = join(instancesRoot, version);
    for (const client of await readDirectoryNames(versionDir)) {
      const clientDir = join(versionDir, client);
      for (const clientUid of await readDirectoryNames(clientDir)) {
        const clientUidDir = join(clientDir, clientUid);
        for (const profile of await readDirectoryNames(clientUidDir)) {
          const profileDir = join(clientUidDir, profile);
          for (const scope of await readDirectoryNames(profileDir)) {
            const logId = runtimeInstanceIdHashFromSegments({
              runtimeVersion: version,
              platformKey: `${process.platform}-${process.arch}`,
              client,
              clientUid,
            });
            const id = `${version}/${client}/${clientUid}/${profile}/${scope}`;
            const instance = await inspectRuntimeInstance({
              id,
              version,
              client,
              scope,
              dir: join(profileDir, scope),
              logsDir: join(runtimeLogRoot({ variant }), 'runtime', logId),
            });
            if (instance && !hasSeenRuntimeInstance(seen, instance)) {
              markRuntimeInstanceSeen(seen, instance);
              instances.push(instance);
            }
          }
        }
      }
    }
  }
}

async function collectLegacyRuntimeInstances(
  legacyRuntimeHome: string,
  instances: RuntimeManagerInstance[],
  seen: Set<string>,
): Promise<void> {
  const legacyInstancesRoot = join(legacyRuntimeHome, 'runtime-instances');
  for (const version of await readDirectoryNames(legacyInstancesRoot)) {
    const versionDir = join(legacyInstancesRoot, version);
    for (const client of await readDirectoryNames(versionDir)) {
      const clientDir = join(versionDir, client);
      for (const scope of await readDirectoryNames(clientDir)) {
        const id = `${version}/${client}/${scope}`;
        const instance = await inspectRuntimeInstance({
          id,
          version,
          client,
          scope,
          dir: join(clientDir, scope),
          logsDir: join(clientDir, scope, 'logs'),
        });
        if (instance && !hasSeenRuntimeInstance(seen, instance)) {
          markRuntimeInstanceSeen(seen, instance);
          instances.push(instance);
        }
      }
    }
  }
}

function runtimeInstanceSeenKeys(instance: RuntimeManagerInstance): string[] {
  return [
    `id:${instance.id}`,
    `dir:${instance.dir}`,
    `lock:${instance.lockPath}`,
  ];
}

function hasSeenRuntimeInstance(seen: Set<string>, instance: RuntimeManagerInstance): boolean {
  return runtimeInstanceSeenKeys(instance).some((key) => seen.has(key));
}

function markRuntimeInstanceSeen(seen: Set<string>, instance: RuntimeManagerInstance): void {
  for (const key of runtimeInstanceSeenKeys(instance)) {
    seen.add(key);
  }
}

/**
 * The tail of one of a runtime instance's logs, named by its current file
 * (`runtime.log`, `mcp.log`): this start's file, or, by name, one an earlier
 * start of the same log left. Only files the instance's listing found are read.
 */
export async function readRuntimeManagerLog(
  instanceId: string,
  log: string,
  fileName?: string,
): Promise<RuntimeManagerLogReadResult> {
  const logFile = await findRuntimeLogFile(instanceId, log);
  let path = logFile.path;
  if (fileName && fileName !== logFile.fileName) {
    if (!logFile.perStart || !runtimeLogFamily(logFile).isMember(fileName)) {
      throw new Error(`"${fileName}" is not a file of ${log}.`);
    }
    path = join(dirname(logFile.path), fileName);
  }
  const tail = await readLogTail(path);
  return {
    instanceId,
    log,
    ...tail,
  };
}

async function findRuntimeLogFile(instanceId: string, log: string): Promise<RuntimeManagerLogFile> {
  const overview = await listRuntimeInstances();
  const instance = overview.instances.find((candidate) => candidate.id === instanceId);
  if (!instance) {
    throw new Error('Runtime instance was not found.');
  }
  const logFile = instance.logs.find((candidate) => candidate.fileName === log);
  if (!logFile) {
    throw new Error(`Runtime log "${log}" is not available.`);
  }
  return logFile;
}

export async function readLogTail(path: string): Promise<RuntimeManagerElectronLogReadResult> {
  try {
    const info = await stat(path);
    const size = info.size;
    const bytesRead = Math.min(size, LOG_READ_LIMIT_BYTES);
    const truncated = size > LOG_READ_LIMIT_BYTES;
    const handle = await open(path, 'r');
    let text = '';
    try {
      const buffer = Buffer.alloc(bytesRead);
      await handle.read(buffer, 0, bytesRead, Math.max(0, size - bytesRead));
      text = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
    // A tail starts mid-line (and maybe mid-character): begin at the first whole line.
    if (truncated) {
      const firstBreak = text.indexOf('\n');
      text = firstBreak === -1 ? '' : text.slice(firstBreak + 1);
    }
    return {
      path,
      exists: true,
      text,
      size,
      bytesRead,
      truncated,
      modifiedAt: info.mtimeMs,
    };
  } catch (error) {
    if (isNotFound(error)) {
      return {
        path,
        exists: false,
        text: '',
        size: 0,
        bytesRead: 0,
        truncated: false,
      };
    }
    return {
      path,
      exists: false,
      text: '',
      size: 0,
      bytesRead: 0,
      truncated: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * A log kept one file per launch (the desktop app) or per start (a runtime):
 * `<stem>.log` for the one running now, `<stem>.<started>.log` for earlier ones.
 */
type LaunchLogFamily = {
  currentName: string;
  isMember: (fileName: string) => boolean;
  /** Text a launch's first lines carry; absent for logs that have no start line. */
  launchMarker?: string;
  version?: RegExp;
};

const DESKTOP_LOG_FAMILY: LaunchLogFamily = {
  currentName: DESKTOP_LOG_FILE_NAME,
  isMember: isDesktopLogFileName,
  launchMarker: '[main] configured app identity',
  version: LAUNCH_VERSION,
};

function runtimeLogFamily({ kind, fileName }: RuntimeManagerLogFile): LaunchLogFamily {
  const stem = escapeRegExp(fileName.replace(/\.log$/, ''));
  const archive = new RegExp(`^${stem}\\.\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}-\\d{2}(?:-\\d+)?\\.log$`);
  // runtime.log.1… from before runtime logs were kept per start.
  const legacy = new RegExp(`^${escapeRegExp(fileName)}\\.\\d+$`);
  return {
    currentName: fileName,
    isMember: (name) => name === fileName || archive.test(name) || legacy.test(name),
    ...(kind === 'runtime' ? { launchMarker: 'Runtime starting', version: RUNTIME_START_VERSION } : {}),
  };
}

/**
 * The files of a launch log, the one running now first, then newest first,
 * each with when it started and, when its first lines say, the app version.
 */
export async function listLaunchLogFiles(dir: string, family: LaunchLogFamily): Promise<LaunchLogFile[]> {
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && family.isMember(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const files = await Promise.all(names.map(async (fileName): Promise<LaunchLogFile | null> => {
    const path = join(dir, fileName);
    try {
      const info = await stat(path);
      const head = await readHead(path, LAUNCH_LOG_HEAD_BYTES);
      return {
        fileName,
        path,
        size: info.size,
        modifiedAt: info.mtimeMs,
        current: fileName === family.currentName,
        startedAt: archiveStartedAt(fileName) ?? firstEntryTime(head),
        // A launch writes its start line first; a file without one continues a long launch.
        startsLaunch: family.launchMarker ? head.includes(family.launchMarker) : true,
        version: family.version?.exec(head)?.[1] ?? null,
      };
    } catch {
      return null;
    }
  }));
  return files
    .filter((file): file is LaunchLogFile => file !== null)
    .sort((left, right) => Number(right.current) - Number(left.current)
      || (right.startedAt ?? right.modifiedAt) - (left.startedAt ?? left.modifiedAt));
}

/** The desktop log of this launch (`main.log`) and of earlier launches (`main.<started>.log`). */
export function listDesktopLogFiles(dir: string): Promise<LaunchLogFile[]> {
  return listLaunchLogFiles(dir, DESKTOP_LOG_FAMILY);
}

/** A runtime log's file of this start and of earlier starts; empty for logs not kept per start. */
export async function listRuntimeLogFiles(instanceId: string, log: string): Promise<LaunchLogFile[]> {
  const logFile = await findRuntimeLogFile(instanceId, log);
  if (!logFile.perStart) return [];
  return listLaunchLogFiles(dirname(logFile.path), runtimeLogFamily(logFile));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function readHead(path: string, bytes: number): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

function firstEntryTime(head: string): number | null {
  // `[2026-10-10 03:38:06.270]` (desktop), `2026-10-10 03:38:06` (runtime), `2026-10-10T03:38:06-0700` (uvicorn).
  const match = /^\[?(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(head);
  if (!match) return null;
  const [, year, month, day, hours, minutes, seconds] = match.map(Number);
  return new Date(year, month - 1, day, hours, minutes, seconds).getTime();
}

async function inspectRuntimeInstance({
  id,
  version,
  client,
  scope,
  dir,
  logsDir,
  lockPath,
  pyappDir,
}: {
  id: string;
  version: string;
  client: string;
  scope: string;
  dir: string;
  logsDir: string;
  lockPath?: string;
  pyappDir?: string;
}): Promise<RuntimeManagerInstance | null> {
  const resolvedLockPath = lockPath ?? join(dir, 'runtime.lock');
  const logs = await buildRuntimeLogFiles(dir, logsDir);
  const lazyDependencies = await buildLazyDependencies(logsDir);
  const runtimeLogPath = logPathForKind(logs, 'runtime');
  const onboardingLogPath = logPathForKind(logs, 'onboarding');
  const serverLogPath = logPathForKind(logs, 'server');
  const accessLogPath = logPathForKind(logs, 'access');
  const lock = await readRuntimeLock(resolvedLockPath);

  if (!lock) {
    if (!(await hasInstanceArtifacts(logsDir, runtimeLogPath, onboardingLogPath, pyappDir ?? join(dir, 'pyapp')))) {
      return null;
    }
    return {
      id,
      version,
      client,
      scope,
      dir,
      logsDir,
      lockPath: resolvedLockPath,
      runtimeLogPath,
      onboardingLogPath,
      serverLogPath,
      accessLogPath,
      logs,
      lazyDependencies,
      status: 'stopped',
      pid: null,
      port: null,
      runtimeUrl: null,
      healthy: false,
      uptime: null,
      lockVersion: null,
      healthVersion: null,
      startedAt: null,
      error: null,
    };
  }

  const pid = typeof lock.pid === 'number' && Number.isInteger(lock.pid) ? lock.pid : null;
  const port = typeof lock.port === 'number' && Number.isInteger(lock.port) ? lock.port : null;
  const runtimeUrl = port ? `http://127.0.0.1:${port}` : null;
  const lockVersion = typeof lock.version === 'string' ? lock.version : null;
  const startedAt = typeof lock.started_at === 'string' ? lock.started_at : null;

  let status: RuntimeManagerInstance['status'] = 'stale';
  let healthy = false;
  let uptime: number | null = null;
  let healthVersion: string | null = null;
  let error: string | null = null;

  if (!pid || !port) {
    error = 'Lock file is missing a valid pid or port.';
  } else {
    const health = await fetchRuntimeHealth(runtimeUrl!);
    if (health.ok) {
      const healthPid = typeof health.payload.pid === 'number' ? health.payload.pid : null;
      if (healthPid === pid && health.payload.ok === true) {
        status = 'running';
        healthy = true;
        uptime = typeof health.payload.uptime === 'number' ? health.payload.uptime : null;
        healthVersion = typeof health.payload.version === 'string' ? health.payload.version : null;
      } else {
        error = healthPid == null
          ? 'Runtime health did not include a pid.'
          : `Runtime health pid ${healthPid} does not match lock pid ${pid}.`;
      }
    } else {
      error = health.error;
    }
  }

  return {
    id,
    version,
    client,
    scope,
    dir,
    logsDir,
    lockPath: resolvedLockPath,
    runtimeLogPath,
    onboardingLogPath,
    serverLogPath,
    accessLogPath,
    logs,
    lazyDependencies,
    status,
    pid,
    port,
    runtimeUrl,
    healthy,
    uptime,
    lockVersion,
    healthVersion,
    startedAt,
    error,
  };
}

async function buildLazyDependencies(logsDir: string): Promise<RuntimeManagerLazyDependency[]> {
  let names: string[];
  try {
    const dirents = await readdir(logsDir, { withFileTypes: true });
    names = dirents
      .filter((entry) => entry.isFile() && LAZY_STATE_FILE_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }

  const deps: RuntimeManagerLazyDependency[] = [];
  for (const name of names) {
    const group = LAZY_STATE_FILE_RE.exec(name)?.[1] ?? name;
    const path = join(logsDir, name);
    const info = await statLogFile(path);
    let status: string | null = null;
    let attempt: number | null = null;
    let lastSucceededAt: string | null = null;
    let lastError: string | null = null;
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        status = typeof parsed.status === 'string' ? parsed.status : null;
        attempt = typeof parsed.attempt === 'number' ? parsed.attempt : null;
        lastSucceededAt = typeof parsed.lastSucceededAt === 'string' ? parsed.lastSucceededAt : null;
        lastError = typeof parsed.lastError === 'string' ? parsed.lastError : null;
      }
    } catch {
      // Unparseable state file — still surface its path/size for debugging.
    }
    deps.push({ group, path, exists: info.exists, size: info.size, status, attempt, lastSucceededAt, lastError });
  }
  return deps;
}

/** The runtime's own logs, then each feature's `<name>.log` in the folder, by name. */
async function buildRuntimeLogFiles(dir: string, logsDir: string): Promise<RuntimeManagerLogFile[]> {
  const own = await Promise.all(
    (Object.entries(RUNTIME_LOG_FILES) as [RuntimeManagerLogKind, string][])
      .map(async ([kind, fileName]) => logFileInfo(dir, logsDir, kind, fileName)),
  );
  const taken = new Set([...Object.values(RUNTIME_LOG_FILES), ...own.map((log) => log.fileName), ...LEGACY_RUNTIME_LOG_NAMES]);
  return [...own, ...(await featureLogFiles(logsDir, taken))];
}

/**
 * A feature's log: any other `<name>.log` the runtime writes in its log folder
 * (`log_files.feature_log`), kept per start like runtime.log. Earlier starts'
 * `<name>.<started>.log` files belong to it, not listed beside it.
 */
async function featureLogFiles(logsDir: string, taken: ReadonlySet<string>): Promise<RuntimeManagerLogFile[]> {
  let entries;
  try {
    entries = await readdir(logsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.log')
      && !taken.has(entry.name) && archiveStartedAt(entry.name) === null)
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
  return Promise.all(names.map(async (fileName) => {
    const path = join(logsDir, fileName);
    const info = await statLogFile(path);
    return { kind: null, fileName, path, exists: info.exists, size: info.size, perStart: true };
  }));
}

async function logFileInfo(
  dir: string,
  logsDir: string,
  kind: RuntimeManagerLogKind,
  fileName: string,
): Promise<RuntimeManagerLogFile> {
  const preferredPath = join(logsDir, fileName);
  const preferred = await statLogFile(preferredPath);
  const perStart = PER_START_RUNTIME_LOGS.has(kind);
      if (preferred.exists || (kind !== 'runtime' && kind !== 'onboarding')) {
    return {
      kind,
      fileName,
      path: preferredPath,
      exists: preferred.exists,
      size: preferred.size,
      perStart,
    };
  }

  const fallbackNames = kind === 'onboarding'
    ? ['onboarding.log']
    : [fileName];
  for (const fallbackName of fallbackNames) {
    const legacyLogsPath = join(logsDir, fallbackName);
    const legacyLogs = await statLogFile(legacyLogsPath);
    if (legacyLogs.exists) {
      return {
        kind,
        fileName: fallbackName,
        path: legacyLogsPath,
        exists: true,
        size: legacyLogs.size,
        perStart,
      };
    }
  }

  const legacyPath = join(dir, kind === 'onboarding' ? 'onboarding.log' : fileName);
  const legacy = await statLogFile(legacyPath);
  return {
    kind,
    fileName: legacy.exists && kind === 'onboarding' ? 'onboarding.log' : fileName,
    path: legacy.exists ? legacyPath : preferredPath,
    exists: legacy.exists,
    size: legacy.size,
    perStart,
  };
}

async function statLogFile(path: string): Promise<{ exists: boolean; size: number | null }> {
  try {
    const info = await stat(path);
    return {
      exists: true,
      size: info.size,
    };
  } catch (error) {
    if (isNotFound(error)) {
      return {
        exists: false,
        size: null,
      };
    }
    return {
      exists: false,
      size: null,
    };
  }
}

function logPathForKind(logs: RuntimeManagerLogFile[], kind: RuntimeManagerLogKind): string {
  const log = logs.find((candidate) => candidate.kind === kind);
  if (log) return log.path;
  return '';
}

async function fetchRuntimeHealth(runtimeUrl: string): Promise<
  | { ok: true; payload: RuntimeHealth }
  | { ok: false; error: string }
> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await desktopHttp(`${runtimeUrl}/health`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, error: `Health check returned HTTP ${response.status}.` };
    }
    const payload = await response.json();
    if (!payload || typeof payload !== 'object') {
      return { ok: false, error: 'Health check returned malformed JSON.' };
    }
    return { ok: true, payload: payload as RuntimeHealth };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return { ok: false, error: 'Health check timed out.' };
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function readRuntimeLock(path: string): Promise<RuntimeLock | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as RuntimeLock : null;
  } catch {
    return null;
  }
}

async function readRuntimeRegistryRecord(path: string): Promise<{
  instanceId: string;
  runtimeVersion: string;
  client: string;
  scope: string;
  paths: {
    logDir: string;
    instanceDir: string;
    lockPath: string;
    pyappDir: string;
  };
} | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as RuntimeRegistryRecord;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.schemaVersion !== 1) return null;
    if (
      typeof parsed.instanceId !== 'string'
      || typeof parsed.runtimeVersion !== 'string'
      || typeof parsed.client !== 'string'
      || typeof parsed.scope !== 'string'
      || !parsed.paths
      || typeof parsed.paths !== 'object'
    ) {
      return null;
    }
    const paths = parsed.paths as RuntimeRegistryPaths;
    if (
      typeof paths.logDir !== 'string'
      || typeof paths.instanceDir !== 'string'
      || typeof paths.lockPath !== 'string'
      || typeof paths.pyappDir !== 'string'
    ) {
      return null;
    }
    return {
      instanceId: parsed.instanceId,
      runtimeVersion: parsed.runtimeVersion,
      client: parsed.client,
      scope: parsed.scope,
      paths: {
        logDir: paths.logDir,
        instanceDir: paths.instanceDir,
        lockPath: paths.lockPath,
        pyappDir: paths.pyappDir,
      },
    };
  } catch {
    return null;
  }
}

async function readDirectoryNames(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => name !== '.' && name !== '..')
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

async function readJsonFileNames(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

async function hasInstanceArtifacts(...paths: string[]): Promise<boolean> {
  for (const path of paths) {
    try {
      await stat(path);
      return true;
    } catch {
      // Continue checking other marker paths.
    }
  }
  return false;
}

function isNotFound(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ENOENT',
  );
}
