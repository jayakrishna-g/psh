import { ipcMain, type BrowserWindow } from 'electron';
import log from 'electron-log/main.js';
import { IPC } from '../../shared/channels.js';
import type { PtySessionInfo } from '../../shared/terminal-types.js';
import { normalizeIssue } from '../issues/issue-normalizer.js';
import type { IssueStore } from '../issues/issue-store.js';
import { ptyManager, type PtyCreateOpts } from '../pty/pty-manager.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import { sshAuthenticationViews } from '../ssh/sessions.js';

export function registerPtyIpc(
  getWindow: () => BrowserWindow | null,
  issueStore: IssueStore,
  orchestrator: Orchestrator,
): void {
  for (const manager of [ptyManager, sshAuthenticationViews]) {
    manager.on('data', ({ id, data }: { id: string; data: string }) => {
      const win = getWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.ptyData, { id, data });
      }
    });

    manager.on('exit', ({ id, exitCode }: { id: string; exitCode: number }) => {
      const win = getWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.ptyExit, { id, exitCode });
      }
    });

    manager.on('status', ({ id, session }: { id: string; session: PtySessionInfo }) => {
      const win = getWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.ptyStatus, { id, session });
      }
    });
  }

  ipcMain.handle(IPC.ptyCreate, (_e, { id, ...opts }: { id: string } & PtyCreateOpts) => {
    try {
      if (opts.type === 'ssh') {
        if (opts.sessionMode === 'authentication') {
          if (!orchestrator.isSshAvailable()) throw new Error('Local runtime must be authenticated before connecting SSH workspaces.');
          return { ok: true, ...sshAuthenticationViews.attach(id, opts) };
        }
      }
      const { session, replay } = ptyManager.create(id, opts);
      return { ok: true, session, replay };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[pty-create] Failed to spawn terminal: ${msg}`);
      issueStore.add(normalizeIssue(err, {
        dedupeKey: `ipc:${IPC.ptyCreate}:${id}`,
        source: 'ipc',
        title: 'Terminal failed to start',
        retryable: true,
        details: { channel: IPC.ptyCreate, terminalId: id },
      }));
      getWindow()?.webContents.send(IPC.ptyExit, { id, exitCode: -1 });
      return { ok: false, error: msg };
    }
  });

  ipcMain.handle(IPC.ptyList, (_e, { workspaceId }: { workspaceId?: string } = {}) => {
    return ptyManager.list(workspaceId);
  });

  ipcMain.handle(IPC.ptyReplay, (_e, { id }: { id: string }) => {
    const authentication = sshAuthenticationViews.replay(id);
    if (authentication) return { ok: true, ...authentication };
    return ptyManager.replay(id);
  });

  ipcMain.handle(IPC.ptyRename, (_e, { id, name }: { id: string; name: string }) => {
    return ptyManager.rename(id, name);
  });

  ipcMain.handle(IPC.ptyRestart, (_e, { id }: { id: string }) => ptyManager.restart(id));

  ipcMain.handle(IPC.ptyDetach, (_e, { id }: { id: string }) => {
    if (sshAuthenticationViews.has(id)) { sshAuthenticationViews.detach(id); return; }
    return ptyManager.detach(id);
  });

  ipcMain.handle(IPC.ptyClearBuffer, (_e, { id }: { id: string }) => {
    return ptyManager.clearBuffer(id);
  });

  // PTY I/O is fire-and-forget for latency — VS Code does the same.
  // Errors surface via the `pty-exit` event stream rather than per-write promises.
  ipcMain.on(IPC.ptyWrite, (_e, { id, data }: { id: string; data: string }) => {
    try {
      if (sshAuthenticationViews.has(id)) { sshAuthenticationViews.write(id, data); return; }
      ptyManager.write(id, data);
    } catch (err) {
      reportPtyEventIssue(issueStore, err, IPC.ptyWrite, id);
    }
  });

  ipcMain.on(
    IPC.ptyResize,
    (_e, { id, cols, rows }: { id: string; cols: number; rows: number }) => {
      try {
        if (sshAuthenticationViews.has(id)) return;
        ptyManager.resize(id, cols, rows);
      } catch (err) {
        reportPtyEventIssue(issueStore, err, IPC.ptyResize, id);
      }
    },
  );

  ipcMain.on(IPC.ptyKill, (_e, { id }: { id: string }) => {
    try {
      if (sshAuthenticationViews.has(id)) { sshAuthenticationViews.detach(id); return; }
      ptyManager.kill(id);
    } catch (err) {
      reportPtyEventIssue(issueStore, err, IPC.ptyKill, id);
    }
  });
}

function reportPtyEventIssue(issueStore: IssueStore, error: unknown, channel: string, terminalId: string): void {
  log.warn(`[pty:${channel}] event failed:`, error);
  issueStore.add(normalizeIssue(error, {
    dedupeKey: `ipc:${channel}:${terminalId}`,
    source: 'ipc',
    title: 'Terminal command failed',
    retryable: true,
    details: { channel, terminalId },
  }));
}
