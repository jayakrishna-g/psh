import { once } from 'node:events';
import type { Socket } from 'node:net';
import { Readable, type Writable } from 'node:stream';

export type SessionCommandOptions = {
  input?: Buffer | string | Readable;
  timeoutMs?: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
  output?: Writable;
};

export type SessionCommandResult = { stdout: Buffer; stderr: Buffer; exitCode: number };

const MAX_FRAME = 65_536;
export const DEFAULT_SESSION_COMMAND_TIMEOUT_MS = 30_000;

// Frames: uint8 kind, uint32be byte length, payload. Request=5, stdin=0,
// stdin EOF=1, stdout=2, stderr=3, exit JSON=4, error JSON=6.

function frame(kind: number, data: Buffer = Buffer.alloc(0)): Buffer {
  if (data.length > MAX_FRAME) throw new Error('SSH command frame exceeds limit');
  const header = Buffer.alloc(5);
  header[0] = kind;
  header.writeUInt32BE(data.length, 1);
  return Buffer.concat([header, data]);
}

/** Command bytes use the forwarded socket, never the authentication terminal. */
export async function executeSessionCommand(
  socket: Socket,
  token: string,
  command: string,
  options: SessionCommandOptions = {},
): Promise<SessionCommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SESSION_COMMAND_TIMEOUT_MS;
  const maxBuffer = options.maxBufferBytes ?? 16 * 1024 * 1024;
  const input = options.input instanceof Readable
    ? options.input
    : Readable.from(options.input === undefined ? [] : [options.input]);
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let pending = Buffer.alloc(0);
    let done = false;
    const lifetime = new AbortController();
    const finish = (error?: Error, exitCode = 0) => {
      if (done) return;
      done = true;
      lifetime.abort();
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      options.output?.off('error', outputError);
      options.output?.off('close', outputClosed);
      input.destroy();
      socket.destroy();
      if (error) {
        options.output?.destroy();
        reject(error);
      } else {
        options.output?.end();
        resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode });
      }
    };
    const abort = () => finish(new Error('Remote command cancelled'));
    const outputError = (error: Error) => finish(error);
    const outputClosed = () => finish(new Error('Remote command output stream was closed'));
    const timer = setTimeout(() => finish(new Error(`Remote command timed out after ${timeoutMs}ms`)), timeoutMs);
    options.signal?.addEventListener('abort', abort, { once: true });
    options.output?.on('error', outputError);
    options.output?.on('close', outputClosed);
    socket.on('error', (error) => finish(error));
    void (async () => {
      try {
        for await (const chunk of socket) {
          if (done) break;
          pending = Buffer.concat([pending, chunk]);
          while (pending.length >= 5 && !done) {
            const kind = pending[0];
            const length = pending.readUInt32BE(1);
            if (length > MAX_FRAME) throw new Error('SSH response frame exceeds limit');
            if (pending.length < length + 5) break;
            const data = pending.subarray(5, length + 5);
            pending = pending.subarray(length + 5);
            if (kind === 2 || kind === 3) {
              if (kind === 2 && options.output) {
                if (!options.output.write(data)) {
                  await once(options.output, 'drain', { signal: lifetime.signal });
                }
              } else if (kind === 2) {
                stdout.push(data);
                stdoutBytes += data.length;
              } else {
                stderr.push(data);
                stderrBytes += data.length;
              }
              if (stdoutBytes > maxBuffer || stderrBytes > maxBuffer) throw new Error('Remote command output exceeds buffer limit');
            } else if (kind === 4) {
              const result = JSON.parse(data.toString());
              if (!Number.isInteger(result.exitCode)) throw new Error('Invalid remote command result');
              if (result.timedOut) throw new Error(`Remote command timed out after ${timeoutMs}ms`);
              finish(undefined, result.exitCode);
            } else if (kind === 6) {
              throw new Error(String(JSON.parse(data.toString()).error));
            } else throw new Error('Invalid SSH response frame');
          }
        }
        finish(new Error('SSH command channel ended before completion'));
      } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    })();
    if (options.signal?.aborted) { abort(); return; }
    const send = async (kind: number, bytes?: Buffer) => {
      if (done) return;
      if (!socket.write(frame(kind, bytes))) await once(socket, 'drain', { signal: lifetime.signal });
    };
    void (async () => {
      await send(5, Buffer.from(JSON.stringify({ token, command, timeoutMs })));
      for await (const chunk of input) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        for (let offset = 0; offset < bytes.length && !done; offset += MAX_FRAME) {
          await send(0, bytes.subarray(offset, offset + MAX_FRAME));
        }
      }
      await send(1);
    })().catch((error) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}
