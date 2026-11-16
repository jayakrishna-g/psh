import { spawn } from 'node:child_process';

import { runExecaSync } from './command-runner.js';

export class RuntimeCommandTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Runtime command timed out after ${String(timeoutMs)}ms.`);
    this.name = 'RuntimeCommandTimeoutError';
  }
}

export type RuntimeCommandSpec = {
  command: string;
  argsPrefix: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  reload: boolean;
};

export type RuntimeInvokeResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

export type RuntimeCommandHooks = {
  runSync?: (
    command: string,
    args: string[],
    options: {
      cwd?: string;
      env: NodeJS.ProcessEnv;
      timeoutMs: number;
    },
  ) => RuntimeInvokeResult;
};

export function runRuntimeCommandSync(
  spec: RuntimeCommandSpec,
  args: string[],
  options: {
    timeoutMs: number;
    hooks?: RuntimeCommandHooks;
    beforeRun?: () => void;
  },
): RuntimeInvokeResult {
  options.beforeRun?.();
  const commandArgs = [...spec.argsPrefix, ...args];
  if (options.hooks?.runSync) {
    return options.hooks.runSync(spec.command, commandArgs, {
      cwd: spec.cwd,
      env: spec.env,
      timeoutMs: options.timeoutMs,
    });
  }
  return runExecaSync(spec.command, commandArgs, {
    cwd: spec.cwd,
    env: spec.env,
    timeoutMs: options.timeoutMs,
  });
}

export async function runRuntimeCommandAsync(
  spec: RuntimeCommandSpec,
  args: string[],
  options: {
    timeoutMs: number;
    hooks?: RuntimeCommandHooks;
    beforeRun?: () => void;
  },
): Promise<RuntimeInvokeResult> {
  options.beforeRun?.();
  const commandArgs = [...spec.argsPrefix, ...args];
  if (options.hooks?.runSync) {
    return options.hooks.runSync(spec.command, commandArgs, {
      cwd: spec.cwd,
      env: spec.env,
      timeoutMs: options.timeoutMs,
    });
  }

  return await new Promise<RuntimeInvokeResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timeoutError: Error | null = null;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(spec.command, commandArgs, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // Own the CLI launcher and interpreter as a group on POSIX. The Runtime
      // CLI deliberately launches its serving worker in a separate session.
      detached: process.platform !== 'win32',
    });
    const signalOwnedCommand = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      } catch { /* The owned command may already have exited. */ }
    };
    const timeout = setTimeout(() => {
      timeoutError = new RuntimeCommandTimeoutError(options.timeoutMs);
      if (process.platform === 'win32' && child.pid && child.exitCode === null && child.signalCode === null) {
        // Kill the live PyApp launcher's interpreter tree before terminating
        // just the parent. Never target a daemon discovered from a lock/PID file.
        const reaper = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore', windowsHide: true, timeout: 1_000,
        });
        reaper.on('error', () => { /* Forced child cleanup below remains bounded. */ });
        reaper.unref();
      } else {
        signalOwnedCommand('SIGTERM');
      }
      escalation = setTimeout(() => {
        finish({ status: null, stdout, stderr, error: timeoutError! });
      }, 500);
    }, options.timeoutMs);
    const finish = (result: RuntimeInvokeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(escalation);
      if (timeoutError) signalOwnedCommand('SIGKILL');
      // An orphaned interpreter may retain inherited pipes after its launcher
      // dies. Queue progress must not depend on that descendant emitting close.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      resolve(result);
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', (error) => {
      finish({ status: null, stdout, stderr, error });
    });
    child.once('close', (code) => {
      finish({
        status: timeoutError ? null : code,
        stdout,
        stderr,
        error: timeoutError ?? undefined,
      });
    });
  });
}
