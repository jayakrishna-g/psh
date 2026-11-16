import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { BackoffPolicyOptions } from '../../runtime-supervision/backoff-policy.js';
import type { RuntimeCliAdapter } from '../runtime-cli.js';
import { PACKAGED_RUNTIME_SETUP_TIMEOUT_MS } from './packaged-runtime.js';
import {
  runtimeLazyDependencyConstraintsFile,
  runtimeLazyDependencyGroups,
  type RuntimeLazyDependencyGroup,
} from './runtime-constraints.js';
import {
  runInstallUntilComplete,
  startBackgroundInstall,
  type BackgroundInstallRetry,
} from './background-installer.js';

export type RuntimeLazyDependencyStatus = 'pending' | 'installing' | 'retrying' | 'ready' | 'failed';

export type RuntimeLazyDependencyState = {
  status: RuntimeLazyDependencyStatus;
  constraintsPath: string | null;
  constraintsHash: string | null;
  attempt: number;
  lastAttemptAt: string | null;
  lastSucceededAt: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
};

export type RuntimeLazyDependencyInstallOptions = {
  adapter: RuntimeCliAdapter;
  /** Per-group state file path. Each group owns its own file (no shared-file race). */
  statePathFor: (group: RuntimeLazyDependencyGroup) => string;
  /** Dedicated lazy-install log (NDJSON), separate from the hot-path setup log. */
  logPath: string;
  groups?: RuntimeLazyDependencyGroup[];
  signal?: AbortSignal;
  retry?: BackoffPolicyOptions;
  onBackgroundSettled?: (group: RuntimeLazyDependencyGroup) => void;
  onBackgroundFailed?: (group: RuntimeLazyDependencyGroup, error: unknown) => void;
};

const DEFAULT_GROUPS = runtimeLazyDependencyGroups();
const LAZY_LOG_MAX_BYTES = 512 * 1024;
const LAZY_STATE_SCHEMA_VERSION = 1;

function iso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function fileSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeFileAtomic(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, contents, 'utf-8');
  renameSync(tmp, path);
}

function appendLazyLog(
  logPath: string,
  entry: { group: RuntimeLazyDependencyGroup; phase: string; [key: string]: unknown },
): void {
  // Diagnostic only — never let logging break an install.
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    try {
      if (statSync(logPath).size > LAZY_LOG_MAX_BYTES) {
        rmSync(`${logPath}.1`, { force: true });
        renameSync(logPath, `${logPath}.1`);
      }
    } catch {
      // No existing log to rotate.
    }
    appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf-8');
  } catch {
    // Swallow logging failures.
  }
}

function defaultState(constraintsPath: string | null, constraintsHash: string | null): RuntimeLazyDependencyState {
  return {
    status: 'pending',
    constraintsPath,
    constraintsHash,
    attempt: 0,
    lastAttemptAt: null,
    lastSucceededAt: null,
    lastError: null,
    nextRetryAt: null,
  };
}

function readLazyState(statePath: string): RuntimeLazyDependencyState | null {
  if (!existsSync(statePath)) return null;
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (raw.schemaVersion !== LAZY_STATE_SCHEMA_VERSION) return null;
  const status = raw.status;
  if (
    status !== 'pending' &&
    status !== 'installing' &&
    status !== 'retrying' &&
    status !== 'ready' &&
    status !== 'failed'
  ) {
    return null;
  }
  return {
    status,
    constraintsPath: typeof raw.constraintsPath === 'string' ? raw.constraintsPath : null,
    constraintsHash: typeof raw.constraintsHash === 'string' ? raw.constraintsHash : null,
    attempt: typeof raw.attempt === 'number' ? raw.attempt : 0,
    lastAttemptAt: typeof raw.lastAttemptAt === 'string' ? raw.lastAttemptAt : null,
    lastSucceededAt: typeof raw.lastSucceededAt === 'string' ? raw.lastSucceededAt : null,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    nextRetryAt: typeof raw.nextRetryAt === 'string' ? raw.nextRetryAt : null,
  };
}

// Each group owns its own state file, so this is a full atomic write (no
// read-modify-merge) and there is no inter-group race.
function writeLazyState(
  statePath: string,
  group: RuntimeLazyDependencyGroup,
  state: RuntimeLazyDependencyState,
): void {
  writeFileAtomic(statePath, `${JSON.stringify({ schemaVersion: LAZY_STATE_SCHEMA_VERSION, group, ...state }, null, 2)}\n`);
}

function groupInstallKey(
  options: RuntimeLazyDependencyInstallOptions,
  group: RuntimeLazyDependencyGroup,
  constraintsHash: string,
): string {
  const command = options.adapter.commandInfo();
  return JSON.stringify({
    group,
    constraintsHash,
    command: command.command,
    argsPrefix: command.argsPrefix,
    statePath: options.statePathFor(group),
  });
}

function shouldSkipGroup(statePath: string, constraintsHash: string): boolean {
  const state = readLazyState(statePath);
  return state?.status === 'ready' && state.constraintsHash === constraintsHash;
}

async function installLazyDependencyGroupOnce(
  options: RuntimeLazyDependencyInstallOptions,
  group: RuntimeLazyDependencyGroup,
): Promise<void> {
  const statePath = options.statePathFor(group);
  const constraintsPath = runtimeLazyDependencyConstraintsFile(group);
  if (!constraintsPath) {
    appendLazyLog(options.logPath, { group, phase: 'failed', error: 'missing-constraints' });
    throw new Error(`Missing lazy dependency constraints for ${group}.`);
  }
  const constraintsHash = fileSha256(constraintsPath);
  if (shouldSkipGroup(statePath, constraintsHash)) {
    appendLazyLog(options.logPath, { group, phase: 'skipped', constraintsHash });
    return;
  }

  const attempt = (readLazyState(statePath)?.attempt ?? 0) + 1;
  const startedAt = new Date().toISOString();
  writeLazyState(statePath, group, {
    ...defaultState(constraintsPath, constraintsHash),
    status: 'installing',
    attempt,
    lastAttemptAt: startedAt,
  });
  appendLazyLog(options.logPath, { group, phase: 'installing', attempt, constraintsHash, constraintsPath });

  const result = await options.adapter.invoke(
    ['self', 'pip', 'install', '-r', constraintsPath],
    { timeoutMs: PACKAGED_RUNTIME_SETUP_TIMEOUT_MS },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `${group} lazy dependency install failed.`);
  }

  writeLazyState(statePath, group, {
    ...defaultState(constraintsPath, constraintsHash),
    status: 'ready',
    attempt,
    lastAttemptAt: startedAt,
    lastSucceededAt: new Date().toISOString(),
  });
  appendLazyLog(options.logPath, { group, phase: 'ready', attempt });
}

function patchRetry(
  options: RuntimeLazyDependencyInstallOptions,
  group: RuntimeLazyDependencyGroup,
  retry: BackgroundInstallRetry,
  error: unknown,
): void {
  const statePath = options.statePathFor(group);
  const constraintsPath = runtimeLazyDependencyConstraintsFile(group);
  const constraintsHash = constraintsPath && existsSync(constraintsPath) ? fileSha256(constraintsPath) : null;
  writeLazyState(statePath, group, {
    ...defaultState(constraintsPath, constraintsHash),
    status: 'retrying',
    attempt: retry.attempt,
    lastAttemptAt: new Date().toISOString(),
    lastError: errorMessage(error),
    nextRetryAt: iso(retry.nextRetryAt),
  });
  appendLazyLog(options.logPath, {
    group,
    phase: 'retrying',
    attempt: retry.attempt,
    error: errorMessage(error),
    nextRetryAt: iso(retry.nextRetryAt),
  });
}

function patchFailed(
  options: RuntimeLazyDependencyInstallOptions,
  group: RuntimeLazyDependencyGroup,
  error: unknown,
): void {
  const statePath = options.statePathFor(group);
  const constraintsPath = runtimeLazyDependencyConstraintsFile(group);
  const constraintsHash = constraintsPath && existsSync(constraintsPath) ? fileSha256(constraintsPath) : null;
  const previous = readLazyState(statePath);
  const failedAt = new Date().toISOString();
  writeLazyState(statePath, group, {
    ...defaultState(constraintsPath, constraintsHash),
    status: 'failed',
    attempt: previous?.attempt ?? 0,
    lastAttemptAt: previous?.lastAttemptAt ?? failedAt,
    lastError: errorMessage(error),
  });
  appendLazyLog(options.logPath, { group, phase: 'failed', error: errorMessage(error) });
}

export async function installLazyDependenciesUntilComplete(
  options: RuntimeLazyDependencyInstallOptions,
): Promise<void> {
  const groups = options.groups ?? DEFAULT_GROUPS;
  const results = await Promise.allSettled(groups.map((group) => (
    runInstallUntilComplete({
      signal: options.signal,
      retry: {
        ...options.retry,
        maxFailures: options.retry?.maxFailures ?? 5,
      },
      run: () => installLazyDependencyGroupOnce(options, group),
      onRetry: (error, retry) => patchRetry(options, group, retry, error),
    })
  )));
  let firstFailure: unknown = null;
  results.forEach((result, index) => {
    if (result.status !== 'rejected') return;
    const group = groups[index];
    if (group) patchFailed(options, group, result.reason);
    firstFailure ??= result.reason;
  });
  if (firstFailure) throw firstFailure;
}

export function startLazyDependenciesInBackground(
  options: RuntimeLazyDependencyInstallOptions,
): Array<Promise<void> | null> {
  const groups = options.groups ?? DEFAULT_GROUPS;
  return groups.map((group) => {
    const constraintsPath = runtimeLazyDependencyConstraintsFile(group);
    const constraintsHash = constraintsPath && existsSync(constraintsPath) ? fileSha256(constraintsPath) : 'missing';
    return startBackgroundInstall({
      key: groupInstallKey(options, group, constraintsHash),
      signal: options.signal,
      retry: {
        ...options.retry,
        maxFailures: Number.POSITIVE_INFINITY,
      },
      run: () => installLazyDependencyGroupOnce(options, group),
      onRetry: (error, retry) => patchRetry(options, group, retry, error),
      onSettled: () => options.onBackgroundSettled?.(group),
      onFailed: (error) => {
        patchFailed(options, group, error);
        options.onBackgroundFailed?.(group, error);
      },
      failureValue: () => undefined,
    });
  });
}
