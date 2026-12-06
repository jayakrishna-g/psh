import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { RuntimeCommandTimeoutError } from './process-launcher.js';

export const PACKAGED_RUNTIME_SETUP_TIMEOUT_MS = 8 * 60_000;
export const PACKAGED_RUNTIME_INSTALL_DIR_ENV_KEY = 'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME';
export const RUNTIME_REGISTRY_RECORD_ENV_KEY = 'CAIRNLY_RUNTIME_REGISTRY_RECORD';

type RuntimeCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

export type PackagedRuntimeWarmEvent =
  | {
      type: 'warming';
      timeoutMs: number;
      installDir: string | null;
      installDirExists: boolean | null;
    }
  | {
      type: 'restoring';
      installDir: string | null;
      timeoutMs: number;
      result: RuntimeCommandResult;
    }
  | {
      type: 'retrying_after_restore';
      installDir: string | null;
      timeoutMs: number;
    }
  | {
      type: 'restore_failed';
      result: RuntimeCommandResult;
      output: string;
      timeoutMs: number;
    }
  | {
      type: 'failed';
      result: RuntimeCommandResult;
      output: string;
      timeoutMs: number;
    }
  | {
      type: 'ready';
      warmedAt: string | null;
    };

export type PackagedRuntimeWarmOptions = {
  env: NodeJS.ProcessEnv;
  expectedRuntimeVersion?: string;
  runVersionCommand: (timeoutMs: number) => Promise<RuntimeCommandResult>;
  runRestoreCommand: (timeoutMs: number) => Promise<RuntimeCommandResult>;
  onEvent?: (event: PackagedRuntimeWarmEvent) => void;
};

function stringEnv(env: NodeJS.ProcessEnv, key: string): string | null {
  const value = env[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function writeFileAtomic(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, contents, 'utf-8');
  renameSync(tmp, path);
}

export function packagedRuntimeInstallDirFromEnv(env: NodeJS.ProcessEnv): string | null {
  return stringEnv(env, PACKAGED_RUNTIME_INSTALL_DIR_ENV_KEY);
}

export function patchRuntimeRegistryPyAppState(
  env: NodeJS.ProcessEnv,
  state: 'checking' | 'ready' | 'failed',
  lastWarmSucceededAt: string | null,
  failureReason: string | null,
): void {
  const registryPath = stringEnv(env, RUNTIME_REGISTRY_RECORD_ENV_KEY);
  if (!registryPath || !existsSync(registryPath)) return;
  const record = readJsonObject(registryPath);
  if (!record || record.schemaVersion !== 1) return;
  const existingPyapp = record.pyapp && typeof record.pyapp === 'object' && !Array.isArray(record.pyapp)
    ? record.pyapp as Record<string, unknown>
    : {};
  record.pyapp = {
    ...existingPyapp,
    state,
    installDir: packagedRuntimeInstallDirFromEnv(env),
    installDirExists: installDirExists(env),
    lastWarmAttemptAt: new Date().toISOString(),
    lastWarmSucceededAt,
    lastFailureReason: failureReason,
  };
  writeFileAtomic(registryPath, `${JSON.stringify(record, null, 2)}\n`);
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

function commandOutput(result: RuntimeCommandResult): string {
  return trimmedCommandOutput(result.stderr)
    ?? trimmedCommandOutput(result.stdout)
    ?? (result.error instanceof Error ? result.error.message : null)
    ?? `exit status ${String(result.status)}`;
}

function commandFailed(result: RuntimeCommandResult): boolean {
  return Boolean(result.error) || result.status !== 0;
}

function installDirExists(env: NodeJS.ProcessEnv): boolean | null {
  const installDir = packagedRuntimeInstallDirFromEnv(env);
  return installDir ? existsSync(installDir) : null;
}

export async function warmPackagedRuntimeAssets(
  options: PackagedRuntimeWarmOptions,
): Promise<{ warmedAt: string | null; skipped: boolean }> {
  const installDir = packagedRuntimeInstallDirFromEnv(options.env);
  patchRuntimeRegistryPyAppState(options.env, 'checking', null, null);
  options.onEvent?.({
    type: 'warming',
    timeoutMs: PACKAGED_RUNTIME_SETUP_TIMEOUT_MS,
    installDir,
    installDirExists: installDirExists(options.env),
  });

  let result = await options.runVersionCommand(PACKAGED_RUNTIME_SETUP_TIMEOUT_MS);

  if (commandFailed(result) && !(result.error instanceof RuntimeCommandTimeoutError)) {
    options.onEvent?.({
      type: 'restoring',
      installDir,
      timeoutMs: PACKAGED_RUNTIME_SETUP_TIMEOUT_MS,
      result,
    });
    const restoreResult = await options.runRestoreCommand(PACKAGED_RUNTIME_SETUP_TIMEOUT_MS);
    if (commandFailed(restoreResult)) {
      const output = commandOutput(restoreResult);
      patchRuntimeRegistryPyAppState(options.env, 'failed', null, output);
      options.onEvent?.({
        type: 'restore_failed',
        result: restoreResult,
        output,
        timeoutMs: PACKAGED_RUNTIME_SETUP_TIMEOUT_MS,
      });
      throw new Error(`Runtime install restore failed: ${output}`, restoreResult.error ? { cause: restoreResult.error } : undefined);
    }
    options.onEvent?.({
      type: 'retrying_after_restore',
      installDir,
      timeoutMs: PACKAGED_RUNTIME_SETUP_TIMEOUT_MS,
    });
    result = await options.runVersionCommand(PACKAGED_RUNTIME_SETUP_TIMEOUT_MS);
  }

  if (commandFailed(result)) {
    const output = commandOutput(result);
    patchRuntimeRegistryPyAppState(options.env, 'failed', null, output);
    options.onEvent?.({
      type: 'failed',
      result,
      output,
      timeoutMs: PACKAGED_RUNTIME_SETUP_TIMEOUT_MS,
    });
    throw new Error(`Runtime install warm-up failed: ${output}`, result.error ? { cause: result.error } : undefined);
  }

  const warmedAt = new Date().toISOString();
  patchRuntimeRegistryPyAppState(options.env, 'ready', warmedAt, null);
  options.onEvent?.({ type: 'ready', warmedAt });
  return { warmedAt, skipped: false };
}
