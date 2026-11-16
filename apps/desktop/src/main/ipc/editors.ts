/**
 * Editor IPC handlers — owns external editor detection + launching.
 *
 * Extracted from `workspace.ts` to keep that module focused on workspace
 * lifecycle. The `openInVscode` handler stays here for back-compat with
 * the sidebar's NavUser shortcut; `detectEditors` and `launchEditor` are
 * the new APIs the chat-header `OpenInMenu` uses.
 */

import { ipcMain, shell } from 'electron';
import log from 'electron-log/main.js';
import { IPC } from '../../shared/channels.js';
import { normalizeIssue } from '../issues/issue-normalizer.js';
import type { IssueStore } from '../issues/issue-store.js';
import {
  detectAllEditors,
  launchEditor,
  type EditorId,
  type LaunchTarget,
} from '../editors/launch.js';

export function registerEditorsIpc(issueStore: IssueStore): void {
  ipcMain.handle(
    IPC.detectEditors,
    async (): Promise<Record<EditorId, boolean>> => {
      try {
        return await detectAllEditors();
      } catch (err) {
        log.error('[detect-editors] failed:', err);
        issueStore.add(normalizeIssue(err, {
          dedupeKey: `ipc:${IPC.detectEditors}`,
          source: 'ipc',
          title: 'Editor detection failed',
          retryable: true,
          details: { channel: IPC.detectEditors },
        }));
        return { vscode: false, cursor: false, zed: false, sublime: false };
      }
    },
  );

  ipcMain.handle(
    IPC.launchEditor,
    async (
      _event,
      { id, target }: { id: EditorId; target: LaunchTarget },
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!id || !target) return { ok: false, error: 'Missing editor id or target' };
      const result = await launchEditor(id, target);
      if (!result.ok) {
        issueStore.add(normalizeIssue(result.error ?? 'Editor launch failed', {
          dedupeKey: `ipc:${IPC.launchEditor}:${id}`,
          source: 'ipc',
          title: 'Editor launch failed',
          retryable: true,
          details: { channel: IPC.launchEditor, editor: id, target },
        }));
      }
      return result;
    },
  );

  // Back-compat: the sidebar's NavUser shortcut still calls openInVscode
  // with a local path. Bridge to the new `launchEditor` flow.
  ipcMain.handle(
    IPC.openInVscode,
    async (
      _event,
      { path }: { path: string },
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!path) return { ok: false, error: 'No path provided' };
      const result = await launchEditor('vscode', { kind: 'local', path });
      if (!result.ok) {
        issueStore.add(normalizeIssue(result.error ?? 'Editor launch failed', {
          dedupeKey: `ipc:${IPC.openInVscode}`,
          source: 'ipc',
          title: 'Editor launch failed',
          retryable: true,
          details: { channel: IPC.openInVscode, path },
        }));
      }
      return result;
    },
  );

  // Mark `shell` as referenced — we may extend this module later with
  // shell-related editor utilities (e.g. "reveal in editor" patterns).
  void shell;
}
