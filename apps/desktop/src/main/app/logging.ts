/**
 * Desktop main-process logging: `logs/desktop/main.log`, one entry per line,
 * one file per launch (see `log-files.ts`).
 *
 * Diagnostics scripts (`scripts/diagnostics/*cairnly-doctor*`) and the report-issue
 * skill read this file: keep the `[YYYY-MM-DD HH:MM:SS.mmm] [level]` prefix,
 * the `[main] configured app identity:` launch marker and the `[main] launch`
 * line's `version: '…'`.
 */

import os from 'node:os';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import log from 'electron-log/main.js';
import {
  continueInNewLogFile,
  DESKTOP_LOG_FILE_NAME,
  DESKTOP_LOG_MAX_BYTES,
  desktopLogLevel,
  type DesktopLogLevel,
} from './log-files.js';
import { createRendererConsoleForwarder } from './renderer-console.js';

export type DesktopLoggingConfig = {
  filePath: string;
  level: DesktopLogLevel;
};

export function configureDesktopLogging({
  logDir,
  isPackaged,
  env = process.env,
}: {
  logDir: string;
  isPackaged: boolean;
  env?: Record<string, string | undefined>;
}): DesktopLoggingConfig {
  const filePath = join(logDir, DESKTOP_LOG_FILE_NAME);
  const level = desktopLogLevel(env, isPackaged);
  // When the current file's first entry was written: this launch's start, or
  // when a long launch last continued in a new file.
  let fileStartedAt = Date.now();
  log.transports.file.resolvePathFn = () => filePath;
  // Write on a later tick so logging never blocks Electron's main thread.
  log.transports.file.sync = false;
  log.transports.file.level = level;
  log.transports.file.maxSize = DESKTOP_LOG_MAX_BYTES;
  log.transports.file.archiveLogFn = (file) => {
    try {
      void continueInNewLogFile(file.path, fileStartedAt).pruned;
      fileStartedAt = Date.now();
    } catch {
      // A rename fails while another process holds the file open (Windows):
      // keep the newest part, as electron-log's own rotation does.
      (file as typeof file & { crop?: (bytesAfter: number) => void }).crop?.(DESKTOP_LOG_MAX_BYTES / 4);
    }
  };
  // Objects print inline instead of across a dozen timestamp-less lines, so
  // each entry greps, and filters in Settings → Logs, as one line.
  log.transports.file.inspectOptions = { depth: 5, breakLength: Infinity, compact: true };
  log.initialize({ preload: true });
  return { filePath, level };
}

/** What a bug report needs to know about this launch, logged once at startup. */
export function launchDetails({
  version,
  variant,
  isPackaged,
  logLevel,
}: {
  version: string;
  variant: string;
  isPackaged: boolean;
  logLevel: DesktopLogLevel;
}): Record<string, string | number | boolean> {
  return {
    version,
    variant,
    packaged: isPackaged,
    platform: `${process.platform}-${process.arch}`,
    os: os.release(),
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node,
    pid: process.pid,
    logLevel,
  };
}

/**
 * Copy a window's renderer warnings and errors, load failures and hangs into
 * main.log; otherwise they only ever reach a DevTools console nobody has open.
 * What gets copied, and how often, is `renderer-console.ts`'s call.
 */
export function logRendererProblems(win: BrowserWindow, label: string): void {
  const scope = `[renderer:${label}]`;
  const forward = createRendererConsoleForwarder((level, ...parts) => log[level](scope, ...parts));
  win.webContents.on('console-message', (event) => forward(event));

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // -3 is ERR_ABORTED: a navigation replaced by another one, not a failure.
    if (!isMainFrame || errorCode === -3) return;
    log.error(scope, 'page failed to load', { errorCode, errorDescription, url: validatedURL });
  });

  win.on('unresponsive', () => log.warn(scope, 'window stopped responding'));
  win.on('responsive', () => log.info(scope, 'window is responding again'));
}
