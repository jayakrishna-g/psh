import { PassThrough } from 'node:stream';
import type { SSHConnectionIdentity } from './validation.js';
import { DEFAULT_SESSION_COMMAND_TIMEOUT_MS, type SessionCommandOptions, type SessionCommandResult } from './session-channel.js';

type CommandSessionProvider = {
  get(identity: SSHConnectionIdentity): {
    execute(command: string, options?: SessionCommandOptions): Promise<SessionCommandResult>;
  };
};

type CommandSession = ReturnType<CommandSessionProvider['get']>;
const MAX_REMOTE_COMMANDS = 16;

class SessionCommandSlots {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  /** The wait for a slot counts against the caller's timeout; `command` gets what remains. */
  async run<T>(command: (remainingMs: number) => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new Error('Remote command cancelled');
    const deadline = Date.now() + timeoutMs;
    if (this.running < MAX_REMOTE_COMMANDS) {
      this.running += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const leave = (error: Error) => {
          const index = this.waiting.indexOf(grant);
          if (index < 0) return;
          this.waiting.splice(index, 1);
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          reject(error);
        };
        const grant = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => leave(new Error('Remote command cancelled'));
        const timer = setTimeout(
          () => leave(new Error(`Remote command timed out after ${timeoutMs}ms waiting for a session slot`)),
          timeoutMs,
        );
        this.waiting.push(grant);
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
      });
    }
    try {
      if (signal?.aborted) throw new Error('Remote command cancelled');
      return await command(Math.max(1, deadline - Date.now()));
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    }
  }
}

export class SessionCommandRunner {
  private readonly slots = new WeakMap<CommandSession, SessionCommandSlots>();

  constructor(private readonly sessions: CommandSessionProvider) {}

  private withSessionSlot<T>(
    identity: SSHConnectionIdentity,
    options: SessionCommandOptions,
    command: (session: CommandSession, options: SessionCommandOptions) => Promise<T>,
  ): Promise<T> {
    const session = this.sessions.get(identity);
    let slots = this.slots.get(session);
    if (!slots) {
      slots = new SessionCommandSlots();
      this.slots.set(session, slots);
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_SESSION_COMMAND_TIMEOUT_MS;
    return slots.run((remainingMs) => command(session, { ...options, timeoutMs: remainingMs }), timeoutMs, options.signal);
  }

  async run(identity: SSHConnectionIdentity, command: string, options?: SessionCommandOptions) {
    try {
      const result = await this.withSessionSlot(identity, options ?? {}, (session, remaining) => session.execute(command, remaining));
      return {
        ok: result.exitCode === 0,
        stdout: result.stdout.toString('utf8').trim(),
        stderr: result.stderr.toString('utf8').trim(),
        exitCode: result.exitCode,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, stdout: '', stderr: message, timedOut: /timed out/i.test(message) };
    }
  }

  stream(identity: SSHConnectionIdentity, command: string): { stream: PassThrough } {
    const stream = new PassThrough();
    const controller = new AbortController();
    stream.once('close', () => { if (!stream.readableEnded) controller.abort(); });
    void Promise.resolve().then(() => this.withSessionSlot(
      identity,
      { output: stream, signal: controller.signal, timeoutMs: 600_000 },
      (session, remaining) => session.execute(command, remaining),
    )).then((result) => {
      if (result.exitCode !== 0) stream.destroy(new Error(result.stderr.toString('utf8').trim() || `Remote command exited ${result.exitCode}`));
    }).catch((error) => stream.destroy(error instanceof Error ? error : new Error(String(error))));
    return { stream };
  }
}
