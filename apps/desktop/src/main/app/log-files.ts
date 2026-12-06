/**
 * The desktop log's files: one per launch. `main.log` is always the launch
 * that is running now; each earlier launch is `main.<started>.log`, named by
 * the local time of its first entry, e.g. `main.2026-10-10_03-38-06.log`.
 * Diagnostics scripts and the report-issue skill read `main.log` as "this
 * launch", which this layout makes exactly true.
 *
 * Plain Node so tests and the runtime manager can use it without Electron.
 */

import { existsSync, renameSync } from 'node:fs';
import { open, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const DESKTOP_LOG_FILE_NAME = 'main.log';
/** A launch that logs more than this continues in a new `main.log`. */
export const DESKTOP_LOG_MAX_BYTES = 10 * 1024 * 1024;
/** Earlier launches kept, newest first, within the size budget below. */
export const DESKTOP_LOG_KEPT_LAUNCHES = 10;
export const DESKTOP_LOG_ARCHIVE_BUDGET_BYTES = 50 * 1024 * 1024;

/** More files than this started in one second is not a log anyone reads. */
const MAX_SAME_SECOND_FILES = 20;
const ARCHIVE_NAME = /^main\.(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})(?:-(\d+))?\.log$/;
/** Names earlier versions rotated to: electron-log's `main.old.log`, and `main.1.log`…. */
const LEGACY_NAME = /^main\.(?:\d+|old)\.log$/;
const FIRST_ENTRY_TIME = /^\[(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})/;

const LOG_LEVELS = ['error', 'warn', 'info', 'verbose', 'debug', 'silly'] as const;
export type DesktopLogLevel = (typeof LOG_LEVELS)[number];

/**
 * `info` in a packaged app, `debug` in development. `CAIRNLY_DESKTOP_LOG_LEVEL`
 * overrides either, e.g. `debug` while reproducing a bug in an installed build.
 */
export function desktopLogLevel(
  env: Record<string, string | undefined>,
  isPackaged: boolean,
): DesktopLogLevel {
  const requested = env.CAIRNLY_DESKTOP_LOG_LEVEL?.trim().toLowerCase();
  if (requested && (LOG_LEVELS as readonly string[]).includes(requested)) {
    return requested as DesktopLogLevel;
  }
  return isPackaged ? 'info' : 'debug';
}

/** `2026-10-10_03-38-06` in local time, like the log's own timestamps. Safe in file names everywhere. */
export function logStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

export function isDesktopLogFileName(value: unknown): value is string {
  return typeof value === 'string'
    && (value === DESKTOP_LOG_FILE_NAME || ARCHIVE_NAME.test(value) || LEGACY_NAME.test(value));
}

/** `<anything>.<YYYY-MM-DD_HH-MM-SS>[-n].log`: the runtime keeps its logs per start the same way. */
const ARCHIVE_STARTED = /\.(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})(?:-(\d+))?\.log$/;

/** When an earlier launch's (or runtime start's) file starts, from its name; null for anything else. */
export function archiveStartedAt(fileName: string): number | null {
  const match = ARCHIVE_STARTED.exec(fileName);
  if (!match) return null;
  const [, year, month, day, hours, minutes, seconds] = match.map(Number);
  return new Date(year, month - 1, day, hours, minutes, seconds).getTime();
}

/** Newest first: by start time, then by the `-2`, `-3` suffix of same-second starts. */
export function compareArchivesNewestFirst(left: string, right: string): number {
  const order = (name: string) => [archiveStartedAt(name) ?? 0, Number(ARCHIVE_NAME.exec(name)?.[7] ?? 1)];
  const [leftTime, leftPart] = order(left);
  const [rightTime, rightPart] = order(right);
  return rightTime - leftTime || rightPart - leftPart;
}

function archiveName(stamp: string, attempt: number): string {
  return attempt === 1 ? `main.${stamp}.log` : `main.${stamp}-${attempt}.log`;
}

/**
 * Start this launch's log: move what the previous launch wrote, and any file
 * an older version rotated to, to `main.<started>.log`, then keep only the
 * newest launches. Call once, before the first write, and only from the
 * instance holding the single-instance lock: a second launch that is about to
 * hand over must not move the running app's log away.
 *
 * Never throws: if a file can't be moved, this launch appends to it as before.
 */
export async function startNewLaunchLog(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const leftovers = names.filter((name) => name === DESKTOP_LOG_FILE_NAME || LEGACY_NAME.test(name));
  for (const name of leftovers) {
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (info.size === 0) {
        await rm(path, { force: true });
        continue;
      }
      const stamp = (await firstEntryStamp(path)) ?? logStamp(info.birthtimeMs || info.mtimeMs);
      await rename(path, await freeArchivePath(dir, stamp));
    } catch {
      // Held open (Windows) or gone: leave it.
    }
  }
  await pruneLaunchLogs(dir);
}

/**
 * Within a launch, move a full `main.log` aside so logging continues in a new
 * one, then prune: a launch that keeps logging stays within the budget earlier
 * launches keep to. The move is synchronous because electron-log calls its
 * archive hook just before its next write; `pruned` settles when pruning is
 * done and never rejects. `startedAt` is when the full file's first entry was
 * written.
 */
export function continueInNewLogFile(path: string, startedAt: number): { archivedTo: string; pruned: Promise<void> } {
  const dir = dirname(path);
  const stamp = logStamp(startedAt);
  // Number past the highest name taken in that second, not into a gap pruning
  // left, so names stay in the order the files were written.
  let highest = 0;
  for (let attempt = 1; attempt <= MAX_SAME_SECOND_FILES; attempt += 1) {
    if (existsSync(join(dir, archiveName(stamp, attempt)))) highest = attempt;
  }
  const target = join(dir, archiveName(stamp, highest + 1));
  renameSync(path, target);
  return { archivedTo: target, pruned: pruneLaunchLogs(dir) };
}

/** Keep the newest launches within the count and size budgets; the newest always stays. */
export async function pruneLaunchLogs(
  dir: string,
  { keep = DESKTOP_LOG_KEPT_LAUNCHES, budgetBytes = DESKTOP_LOG_ARCHIVE_BUDGET_BYTES } = {},
): Promise<void> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => ARCHIVE_NAME.test(name)).sort(compareArchivesNewestFirst);
  } catch {
    return;
  }
  let total = 0;
  for (const [index, name] of names.entries()) {
    const path = join(dir, name);
    let size = 0;
    try {
      size = (await stat(path)).size;
    } catch {
      continue;
    }
    total += size;
    if (index === 0 || (index < keep && total <= budgetBytes)) continue;
    await rm(path, { force: true }).catch(() => undefined);
  }
}

async function freeArchivePath(dir: string, stamp: string): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    const path = join(dir, archiveName(stamp, attempt));
    try {
      await stat(path);
    } catch {
      return path;
    }
  }
}

/** The local time of a log file's first entry, as a stamp; null when it has none. */
async function firstEntryStamp(path: string): Promise<string | null> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const match = FIRST_ENTRY_TIME.exec(buffer.subarray(0, bytesRead).toString('utf8'));
    return match ? `${match[1]}_${match[2]}-${match[3]}-${match[4]}` : null;
  } finally {
    await handle.close();
  }
}
