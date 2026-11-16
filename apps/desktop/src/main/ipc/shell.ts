/**
 * Shell-level IPC handlers — currently just `revealPath` (open a folder in
 * Finder / Explorer / Nautilus). Extracted from `workspace.ts` for SRP.
 */

import { access } from 'node:fs/promises';
import { ipcMain, shell } from 'electron';
import log from 'electron-log/main.js';
import { IPC } from '../../shared/channels.js';
import { normalizeIssue } from '../issues/issue-normalizer.js';
import type { IssueStore } from '../issues/issue-store.js';

export function registerShellIpc(issueStore: IssueStore): void {
  ipcMain.handle(
    IPC.openExternalUrl,
    async (
      _event,
      { url }: { url: string },
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!url) return { ok: false, error: 'No URL provided' };
      try {
        const parsed = new URL(url);
        if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
          return { ok: false, error: 'Unsupported external URL protocol' };
        }
        await shell.openExternal(parsed.toString());
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error('[open-external-url] failed:', message);
        return { ok: false, error: message };
      }
    },
  );

  ipcMain.handle(
    IPC.revealPath,
    async (
      _event,
      { path }: { path: string },
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!path) return { ok: false, error: 'No path provided' };
      try {
        const result = await shell.openPath(path);
        if (result) {
          issueStore.add(normalizeIssue(result, {
            dedupeKey: `ipc:${IPC.revealPath}:${path}`,
            source: 'ipc',
            title: 'Could not reveal file',
            retryable: false,
            details: { channel: IPC.revealPath, path },
          }));
          return { ok: false, error: result };
        }
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error('[reveal-path] failed:', message);
        issueStore.add(normalizeIssue(err, {
          dedupeKey: `ipc:${IPC.revealPath}:${path}`,
          source: 'ipc',
          title: 'Could not reveal file',
          retryable: false,
          details: { channel: IPC.revealPath, path },
        }));
        return { ok: false, error: message };
      }
    },
  );

  // Select a file (or folder) in Finder / Explorer rather than opening it.
  ipcMain.handle(
    IPC.showItemInFolder,
    async (_event, payload: { path?: unknown }): Promise<{ ok: boolean; error?: string }> => {
      const path = typeof payload?.path === 'string' ? payload.path : '';
      if (!path) return { ok: false, error: 'No path provided' };
      try {
        await access(path);
      } catch {
        return { ok: false, error: `${path} no longer exists.` };
      }
      shell.showItemInFolder(path);
      return { ok: true };
    },
  );
}
