import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import type { RuntimeCommandSpec } from './process-launcher.js';

type MonitorOptions = {
  beforeRun?: () => void;
  timeoutMs?: number;
  idleMs?: number;
  retryDelayMs?: number;
  onSpawn?: (child: ChildProcessWithoutNullStreams) => void;
};

/** One read-only CLI process, with one fresh response per requested poll.
 * No cached daemon state or lifecycle policy lives in this transport.
 */
export class RuntimeStatusMonitor {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending: { promise: Promise<string>; resolve: (line: string) => void; reject: (error: Error) => void } | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private retryAt = 0;

  constructor(
    private readonly spec: RuntimeCommandSpec,
    private readonly scopeArgs: string[],
    private readonly options: MonitorOptions = {},
  ) {}

  request(): Promise<string> {
    if (this.pending) return this.pending.promise;
    if (Date.now() < this.retryAt) return Promise.reject(new Error('Runtime status monitor is in retry backoff.'));
    let resolve!: (line: string) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
    this.pending = { promise, resolve, reject };
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    this.deadline = setTimeout(() => this.fail(new Error('Runtime status monitor response timed out.')), this.options.timeoutMs ?? 30_000);
    try {
      const child = this.child ?? this.start();
      this.setReferenced(child, true);
      child.stdin.write('\n', (error) => {
        if (error && this.child === child) this.fail(new Error('Runtime status monitor input closed.'));
      });
    } catch {
      this.fail(new Error('Runtime status monitor could not start.'));
    }
    return promise;
  }

  close(): void {
    this.failures = 0;
    this.retryAt = 0;
    const pending = this.pending;
    this.pending = null;
    this.retire();
    pending?.reject(new Error('Runtime status monitor closed.'));
  }

  private start(): ChildProcessWithoutNullStreams {
    this.options.beforeRun?.();
    const child = spawn(this.spec.command, [
      ...this.spec.argsPrefix, 'status', '--watch', '--json', ...this.scopeArgs,
    ], { cwd: this.spec.cwd, env: this.spec.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return;
      buffer += chunk;
      // Bound protocol memory and reject unexpected/extra frames, including
      // output from a broken launcher. Never include credential-bearing frames
      // in errors or logs.
      if (buffer.length > 1024 * 1024) {
        this.fail(new Error('Runtime status monitor response is too large.'));
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      if (!this.pending || buffer.slice(newline + 1).length) {
        this.fail(new Error('Runtime status monitor sent an unexpected response.'));
        return;
      }
      try {
        const payload = JSON.parse(line);
        if (typeof payload?.running !== 'boolean' || typeof payload?.healthy !== 'boolean') throw new Error();
      } catch {
        this.fail(new Error('Runtime status monitor sent an invalid response.'));
        return;
      }
      buffer = '';
      const pending = this.pending;
      this.pending = null;
      if (this.deadline) clearTimeout(this.deadline);
      this.deadline = null;
      this.failures = 0;
      this.retryAt = 0;
      // A one-shot CLI client must be able to exit naturally. OS pipe EOF then
      // closes the Python monitor; inactive adapters in a living host retire
      // after two minutes. Active polls keep the same interpreter warm.
      this.setReferenced(child, false);
      this.idle = setTimeout(() => this.close(), this.options.idleMs ?? 120_000);
      this.idle.unref();
      pending.resolve(line);
    });
    child.stderr.resume();
    child.stdin.on('error', () => {
      if (this.child === child) this.fail(new Error('Runtime status monitor input failed.'));
    });
    child.once('error', () => {
      if (this.child === child) this.fail(new Error('Runtime status monitor process failed.'));
    });
    child.once('close', () => {
      if (this.child === child) this.fail(new Error('Runtime status monitor exited.'));
    });
    this.options.onSpawn?.(child);
    return child;
  }

  private fail(error: Error): void {
    const pending = this.pending;
    this.pending = null;
    this.failures = Math.min(this.failures + 1, 6);
    this.retryAt = Date.now() + Math.min(30_000, (this.options.retryDelayMs ?? 1_000) * 2 ** (this.failures - 1));
    this.retire();
    pending?.reject(error);
  }

  private retire(): void {
    if (this.deadline) clearTimeout(this.deadline);
    if (this.idle) clearTimeout(this.idle);
    this.deadline = this.idle = null;
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    // Only the read-only monitor is terminated; it cannot own Runtime storage.
    child.kill('SIGKILL');
    child.unref();
  }

  private setReferenced(child: ChildProcessWithoutNullStreams, referenced: boolean): void {
    const method = referenced ? 'ref' : 'unref';
    child[method]();
    for (const pipe of [child.stdin, child.stdout, child.stderr]) {
      // Node subprocess pipes are net.Socket instances on POSIX and Windows;
      // their public ref/unref methods are omitted from the stream base types.
      (pipe as typeof pipe & { ref?: () => void; unref?: () => void })[method]?.();
    }
  }
}
