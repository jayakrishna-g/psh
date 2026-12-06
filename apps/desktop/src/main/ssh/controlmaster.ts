/**
 * SSH ControlMaster helper — shared across tunnel-manager, remote-bootstrap, and pty-manager.
 *
 * ControlMaster lets multiple `ssh` invocations to the same host share a
 * single underlying TCP connection and a single auth handshake. The first
 * connection opens a master socket; subsequent connections to the same
 * `(user, host, port)` attach to the master in <50ms (no second handshake,
 * no second key prompt). Closing the desktop runs `ssh -O exit` against
 * each known host to clean up the masters.
 *
 * This is the *real* fix for the "two SSH transports" tangle described in
 * the audit. Bootstrap exec, the `-L` tunnel, the `ssh -tt` PTY, and any
 * future `kill` command all share **one** master TCP connection. Without
 * ControlMaster, each of those would re-handshake from scratch.
 *
 * Platform notes:
 *   - macOS / Linux: full support, ControlPath uses %C (hash of conn details)
 *   - Windows: OpenSSH ControlMaster is not supported on Windows. The
 *     `controlMasterArgs()` helper returns an empty array on Windows so
 *     callers don't have to special-case.
 */

import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type ControlMasterTarget = {
  target: string;
  identityFile?: string;
};

/**
 * Ask OpenSSH to send an encrypted request when a connection has received no
 * traffic for 15 seconds. The server response keeps idle NAT/firewall state
 * warm, while three missed responses make the SSH process exit so the host
 * registry can recover the tunnel instead of retaining a half-open socket.
 *
 * These options must be present on every command that could create the shared
 * ControlMaster; options passed by a later mux client cannot update an
 * already-running master.
 */
export function sshKeepAliveArgs(): string[] {
  return [
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ];
}

/**
 * Compress the shared SSH transport. This matters most for bulk, text-heavy
 * responses such as workspace indexes, and must be present on every command
 * that may become the ControlMaster owner.
 */
export function sshCompressionArgs(): string[] {
  return ['-o', 'Compression=yes'];
}

/**
 * Build the OpenSSH ControlMaster argument list. Returns an empty array on
 * Windows (where ControlMaster isn't supported) so callers can spread it
 * unconditionally:
 *
 *     const args = ['-N', '-L', '...', ...controlMasterArgs(), 'host']
 */
export function controlMasterArgs(target: ControlMasterTarget): string[] {
  if (platform() === 'win32') {
    return [];
  }
  return [
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${controlPathPattern(target)}`,
    '-o', 'ControlPersist=10m',
  ];
}

/** Remove one local forward from a shared ControlMaster connection. */
export async function cancelControlMasterForward(opts: {
  target: string;
  sshPort: number;
  localPort: number;
  remotePort: number;
  identityFile?: string;
}): Promise<void> {
  if (platform() === 'win32') return;
  try {
    await execFileAsync(
      'ssh',
      [
        '-o', `ControlPath=${controlPathPattern(opts)}`,
        '-p', String(opts.sshPort),
        '-O', 'cancel',
        '-L', `${opts.localPort}:localhost:${opts.remotePort}`,
        '--', opts.target,
      ],
      { timeout: 2_000, windowsHide: true },
    );
  } catch {
    // The forward or master may already be gone. Nothing to do.
  }
}

/** The directory ControlPath sockets live in. */
export function controlPathDir(): string {
  if (platform() !== 'win32') {
    const userKey = typeof process.getuid === 'function'
      ? String(process.getuid())
      : createHash('sha256').update(homedir()).digest('hex').slice(0, 8);
    // OpenSSH appends a temporary suffix while creating a master socket.
    // Keep the base path short enough for macOS's 104-byte sun_path limit.
    return join('/tmp', `cairnly-ssh-${userKey}`);
  }
  return join(homedir(), '.cairnly', 'ssh-cm');
}

/**
 * `%C` covers the resolved user, host, and port. The prefix keeps config
 * aliases and explicit identity files distinct even when they resolve to the
 * same endpoint.
 */
export function controlPathPattern(target: ControlMasterTarget): string {
  const namespace = createHash('sha256')
    .update(target.target.trim())
    .update('\0')
    .update(target.identityFile?.trim() ?? '')
    .digest('hex')
    .slice(0, 16);
  return join(controlPathDir(), `${namespace}-%C`);
}

/** Make sure the ControlPath directory is private and user-owned before SSH writes to it. */
export async function ensureControlPathDir(): Promise<void> {
  const directory = controlPathDir();
  await mkdir(directory, { recursive: true, mode: 0o700 });

  const entry = await lstat(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw new Error(`SSH ControlPath is not a directory: ${directory}`);
  }

  if (typeof process.getuid === 'function' && entry.uid !== process.getuid()) {
    throw new Error(`SSH ControlPath is not owned by the current user: ${directory}`);
  }

  await chmod(directory, 0o700);
}

/**
 * Close all known ControlMaster sockets for a given alias / target. Called on
 * desktop app quit so we don't leave master daemons running after the app
 * exits. Safe to call when no master exists — `ssh -O exit` errors are
 * ignored. Pass an SSH alias or `user@host`.
 */
export function exitControlMasterArgs(opts: ControlMasterTarget & { sshPort: number }): string[] {
  return [
    '-o', `ControlPath=${controlPathPattern(opts)}`,
    '-p', String(opts.sshPort),
    '-O', 'exit',
    '--', opts.target,
  ];
}

export async function exitControlMaster(
  opts: ControlMasterTarget & { sshPort: number },
): Promise<void> {
  if (platform() === 'win32') return;
  try {
    await execFileAsync(
      'ssh',
      exitControlMasterArgs(opts),
      { timeout: 2_000, windowsHide: true },
    );
  } catch {
    // Master may already be closed. Nothing to do.
  }
}
