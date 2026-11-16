/**
 * PTY Manager — spawns and manages pseudo-terminal processes.
 *
 * Supports local shell sessions and SSH connections (via system `ssh`).
 * SSH PTY sessions share the SSH ControlMaster connection used by the
 * tunnel manager and remote-bootstrap (via `ssh-controlmaster.ts`).
 */

import { EventEmitter } from 'node:events';
import * as pty from 'node-pty';
import { runtimeToolEnv } from '../runtime/runtime-paths.js';

import { normalizeSshConnectionIdentity } from '../ssh/validation.js';
import { buildPtySpawnSpec } from './pty-spawn.js';
import type {
  PtyCreateOpts,
  PtyRestartResult,
  PtyReplayResult,
  PtySessionInfo,
  PtySessionLifetime,
  PtyTarget,
} from '../../shared/terminal-types.js';

export type { PtyCreateOpts } from '../../shared/terminal-types.js';

type PtyRecord = {
  id: string;
  name: string;
  target: PtyTarget;
  lifetime: PtySessionLifetime;
  workspaceId: string | null;
  pty: pty.IPty | null;
  status: 'running' | 'exited';
  cols: number;
  rows: number;
  attached: boolean;
  createdAt: number;
  updatedAt: number;
  exitCode: number | null;
  cwd: string | null;
  title: string | null;
  replayBuffer: string;
  pendingOutput: string;
  flushTimer: NodeJS.Timeout | null;
  generation: number;
};

const MAX_COLS = 500;
const MAX_ROWS = 200;
const MAX_REPLAY_CHARS = 200_000;
const OUTPUT_FLUSH_MS = 16;

function normalizeDimension(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(2, Math.min(max, Math.floor(value)));
}

function validateId(id: string): void {
  if (!/^[A-Za-z0-9._:-]{1,160}$/.test(id)) {
    throw new Error('Invalid terminal id');
  }
}

function normalizeLifetime(value: PtySessionLifetime | undefined): PtySessionLifetime {
  return value === 'workspace' ? 'workspace' : 'pane';
}

function cloneTarget(opts: PtyCreateOpts): PtyTarget {
  if (opts.type === 'ssh') {
    const identity = normalizeSshConnectionIdentity({
      host: opts.host,
      user: opts.user,
      sshPort: opts.port,
      identityFile: opts.identityFile,
      configAlias: opts.configAlias,
    });
    return {
      type: 'ssh',
      host: identity.host,
      user: identity.user || undefined,
      port: identity.sshPort,
      cwd: opts.cwd,
      identityFile: identity.identityFile,
      configAlias: identity.configAlias,
      ...(opts.sessionMode === 'authentication' ? { sessionMode: 'authentication' as const } : {}),
    };
  }
  return {
    type: 'local',
    cwd: opts.cwd || process.env.HOME || '/',
  };
}

function defaultName(target: PtyTarget): string {
  if (target.type === 'ssh') {
    return target.configAlias || target.host || 'SSH';
  }
  return target.cwd ? target.cwd.split('/').filter(Boolean).pop() || target.cwd : 'Terminal';
}

function appendReplay(record: PtyRecord, data: string): void {
  record.replayBuffer += data;
  if (record.replayBuffer.length > MAX_REPLAY_CHARS) {
    record.replayBuffer = record.replayBuffer.slice(record.replayBuffer.length - MAX_REPLAY_CHARS);
  }
}

function applyTerminalMetadata(record: PtyRecord, data: string): boolean {
  let changed = false;
  const titlePattern = /\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  for (const match of data.matchAll(titlePattern)) {
    const title = match[1]?.trim();
    if (title && title !== record.title) {
      record.title = title;
      changed = true;
    }
  }

  const cwdPattern = /\x1b\]7;file:\/\/[^\s/]*(\/[^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  for (const match of data.matchAll(cwdPattern)) {
    const raw = match[1];
    if (!raw) continue;
    try {
      const cwd = decodeURIComponent(raw);
      if (cwd && cwd !== record.cwd) {
        record.cwd = cwd;
        changed = true;
      }
    } catch {
      /* ignore malformed OSC 7 payloads */
    }
  }
  return changed;
}

class PtyManager extends EventEmitter {
  private ptys = new Map<string, PtyRecord>();

  create(id: string, opts: PtyCreateOpts): { session: PtySessionInfo; replay: string } {
    validateId(id);
    const existing = this.ptys.get(id);
    if (existing) {
      existing.attached = true;
      existing.updatedAt = Date.now();
      this.emitStatus(existing);
      return { session: this.snapshot(existing), replay: existing.replayBuffer };
    }

    const target = cloneTarget(opts);
    const record: PtyRecord = {
      id,
      name: opts.name?.trim() || defaultName(target),
      target,
      lifetime: normalizeLifetime(opts.lifetime),
      workspaceId: opts.workspaceId ?? null,
      pty: null,
      status: 'running',
      cols: normalizeDimension(opts.cols, 80, MAX_COLS),
      rows: normalizeDimension(opts.rows, 24, MAX_ROWS),
      attached: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      exitCode: null,
      cwd: target.type === 'local' ? target.cwd : target.cwd ?? null,
      title: null,
      replayBuffer: '',
      pendingOutput: '',
      flushTimer: null,
      generation: 0,
    };
    this.spawn(record);
    this.ptys.set(id, record);
    this.emitStatus(record);
    return { session: this.snapshot(record), replay: '' };
  }

  list(workspaceId?: string): PtySessionInfo[] {
    const sessions = Array.from(this.ptys.values());
    return sessions
      .filter((record) => !workspaceId || record.workspaceId === workspaceId)
      .map((record) => this.snapshot(record));
  }

  replay(id: string): PtyReplayResult {
    const record = this.ptys.get(id);
    if (!record) return { ok: false, error: 'Terminal not found' };
    record.attached = true;
    record.updatedAt = Date.now();
    this.emitStatus(record);
    return { ok: true, session: this.snapshot(record), replay: record.replayBuffer };
  }

  write(id: string, data: string): void {
    const record = this.ptys.get(id);
    if (!record?.pty || record.status !== 'running') return;
    record.pty.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const record = this.ptys.get(id);
    if (!record?.pty || record.status !== 'running') return;
    record.cols = normalizeDimension(cols, record.cols, MAX_COLS);
    record.rows = normalizeDimension(rows, record.rows, MAX_ROWS);
    record.updatedAt = Date.now();
    record.pty.resize(record.cols, record.rows);
    this.emitStatus(record);
  }

  rename(id: string, name: string): PtySessionInfo | null {
    const record = this.ptys.get(id);
    if (!record) return null;
    const trimmed = name.trim();
    record.name = trimmed || defaultName(record.target);
    record.updatedAt = Date.now();
    this.emitStatus(record);
    return this.snapshot(record);
  }

  restart(id: string): PtyRestartResult {
    const record = this.ptys.get(id);
    if (!record) return { ok: false, error: 'Terminal not found' };
    if (record.flushTimer) {
      clearTimeout(record.flushTimer);
      record.flushTimer = null;
    }
    record.pendingOutput = '';
    record.replayBuffer = '';
    record.exitCode = null;
    record.status = 'running';
    record.updatedAt = Date.now();
    try {
      record.pty?.kill();
    } catch {
      /* process may already be gone */
    }
    record.pty = null;
    this.spawn(record);
    this.emitStatus(record);
    return { ok: true, session: this.snapshot(record) };
  }

  detach(id: string): PtySessionInfo | null {
    const record = this.ptys.get(id);
    if (!record) return null;
    record.attached = false;
    record.updatedAt = Date.now();
    this.emitStatus(record);
    return this.snapshot(record);
  }

  clearBuffer(id: string): PtySessionInfo | null {
    const record = this.ptys.get(id);
    if (!record) return null;
    record.replayBuffer = '';
    record.pendingOutput = '';
    record.updatedAt = Date.now();
    this.emitStatus(record);
    return this.snapshot(record);
  }

  kill(id: string): void {
    const record = this.ptys.get(id);
    if (!record) return;
    if (record.flushTimer) clearTimeout(record.flushTimer);
    record.generation += 1;
    try {
      record.pty?.kill();
    } catch {
      /* process may already be gone */
    }
    record.pty = null;
    record.status = 'exited';
    record.attached = false;
    record.updatedAt = Date.now();
    const snapshot = this.snapshot(record);
    this.ptys.delete(id);
    this.emit('status', { id, session: snapshot });
  }

  get(id: string): PtySessionInfo | null {
    const record = this.ptys.get(id);
    return record ? this.snapshot(record) : null;
  }

  killAll(): void {
    for (const id of Array.from(this.ptys.keys())) {
      this.kill(id);
    }
  }

  killWorkspace(workspaceId: string): void {
    for (const [id, record] of this.ptys) {
      if (record.workspaceId === workspaceId) this.kill(id);
    }
  }

  private spawn(record: PtyRecord): void {
    const { command, args, cwd } = buildPtySpawnSpec(record.target);
    const generation = ++record.generation;
    let child: pty.IPty;
    try {
      child = pty.spawn(command, args, {
        name: 'xterm-256color',
        cols: record.cols,
        rows: record.rows,
        cwd,
        env: { ...runtimeToolEnv(), TERM: 'xterm-256color' } as Record<string, string>,
      });
    } catch (error) {
      // node-pty's own message for a command it could not resolve is
      // `File not found: ` — with nothing after the colon, because the path it
      // failed to find is the empty string its search just produced. Naming
      // what we actually asked for is the difference between a user checking
      // their firewall and a user installing OpenSSH.
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        /file not found/i.test(detail)
          ? `Could not start \`${command}\`: not found on this machine.`
            + (record.target.type === 'ssh'
              ? ' Install the OpenSSH client (Settings → Apps → Optional features on Windows),'
                + ' or check that `ssh` runs in your own terminal.'
              : '')
          : detail,
      );
    }
    record.pty = child;
    child.onData((data) => {
      if (record.generation !== generation) return;
      if (applyTerminalMetadata(record, data)) {
        record.updatedAt = Date.now();
        this.emitStatus(record);
      }
      appendReplay(record, data);
      record.pendingOutput += data;
      if (!record.flushTimer) {
        record.flushTimer = setTimeout(() => this.flushOutput(record.id, generation), OUTPUT_FLUSH_MS);
      }
    });
    child.onExit(({ exitCode }) => {
      if (record.generation !== generation) return;
      if (record.flushTimer) {
        clearTimeout(record.flushTimer);
        record.flushTimer = null;
      }
      this.flushOutput(record.id, generation);
      record.pty = null;
      record.status = 'exited';
      record.exitCode = exitCode;
      record.updatedAt = Date.now();
      this.emit('exit', { id: record.id, exitCode });
      this.emitStatus(record);
    });
  }

  private flushOutput(id: string, generation: number): void {
    const record = this.ptys.get(id);
    if (!record || record.generation !== generation) return;
    const data = record.pendingOutput;
    record.pendingOutput = '';
    if (record.flushTimer) {
      clearTimeout(record.flushTimer);
      record.flushTimer = null;
    }
    if (data) {
      this.emit('data', { id, data });
    }
  }

  private snapshot(record: PtyRecord): PtySessionInfo {
    return {
      id: record.id,
      name: record.name,
      status: record.status,
      target: record.target,
      lifetime: record.lifetime,
      workspaceId: record.workspaceId,
      cols: record.cols,
      rows: record.rows,
      attached: record.attached,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      exitCode: record.exitCode,
      cwd: record.cwd,
      title: record.title,
    };
  }

  private emitStatus(record: PtyRecord): void {
    this.emit('status', { id: record.id, session: this.snapshot(record) });
  }
}

export const ptyManager = new PtyManager();
