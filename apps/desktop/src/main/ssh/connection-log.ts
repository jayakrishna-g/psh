import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type SSHConnectionLogLevel = 'info' | 'warn' | 'error';

export type SSHConnectionLogStart = {
  hostId: string;
  label: string;
  host: string;
  user: string;
  port: number;
  operationGeneration: number;
  workspaceIds: string[];
};

const writeQueues = new Map<string, Promise<void>>();
export const SSH_CONNECTION_LOG_READ_LIMIT_BYTES = 2 * 1024 * 1024;

export type SSHConnectionLogReadResult = {
  path: string;
  content: string;
  sizeBytes: number;
  modifiedAtMs: number;
  truncated: boolean;
};

function logLine(
  level: SSHConnectionLogLevel,
  event: string,
  detail: Record<string, unknown>,
): string {
  return `${JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event,
    detail,
  })}\n`;
}

function safeFileSegment(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'remote-host';
}

export async function createSSHConnectionLog(
  directory: string,
  start: SSHConnectionLogStart,
): Promise<string | null> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = [
      timestamp,
      safeFileSegment(start.hostId),
      `g${start.operationGeneration}`,
      randomUUID().slice(0, 8),
    ].join('_');
    const path = join(directory, `${fileName}.log`);
    await writeFile(path, logLine('info', 'connection.started', {
      hostId: start.hostId,
      label: start.label,
      address: `${start.user}@${start.host}:${start.port}`,
      operationGeneration: start.operationGeneration,
      workspaceIds: start.workspaceIds,
    }), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    return path;
  } catch {
    // Connection logging is diagnostic. A read-only or full disk must not
    // prevent the user from reaching their remote workspace.
    return null;
  }
}

export function writeSSHConnectionLog(
  path: string,
  level: SSHConnectionLogLevel,
  event: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  const write = async (): Promise<void> => {
    try {
      await appendFile(path, logLine(level, event, detail), 'utf8');
    } catch {
      // Best effort for the same reason as createSSHConnectionLog.
    }
  };
  const previous = writeQueues.get(path) ?? Promise.resolve();
  const pending = previous.then(write, write);
  const tracked = pending.finally(() => {
    if (writeQueues.get(path) === tracked) writeQueues.delete(path);
  });
  writeQueues.set(path, tracked);
  return tracked;
}

export function flushSSHConnectionLog(path: string): Promise<void> {
  return writeQueues.get(path) ?? Promise.resolve();
}

export async function readSSHConnectionLog(
  path: string,
  maxBytes = SSH_CONNECTION_LOG_READ_LIMIT_BYTES,
): Promise<SSHConnectionLogReadResult> {
  await flushSSHConnectionLog(path);
  const file = await open(path, 'r');
  try {
    const stats = await file.stat();
    const length = Math.min(stats.size, Math.max(1, maxBytes));
    const offset = Math.max(0, stats.size - length);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, offset);
    let content = buffer.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const firstCompleteLine = content.indexOf('\n');
      content = firstCompleteLine >= 0 ? content.slice(firstCompleteLine + 1) : '';
    }
    return {
      path,
      content,
      sizeBytes: stats.size,
      modifiedAtMs: stats.mtimeMs,
      truncated: offset > 0,
    };
  } finally {
    await file.close();
  }
}
