import { ipcMain } from 'electron';
import log from 'electron-log/main.js';
import type { IssueStore } from './issue-store.js';
import { ipcFailureIssue } from './ipc-failure-issue.js';
import { isIssueReported } from './reported-error.js';

type IpcMainHandle = typeof ipcMain.handle;

let installed = false;

export function installIpcSafeHandler(issueStore: IssueStore): void {
  if (installed) return;
  installed = true;

  const originalHandle = ipcMain.handle.bind(ipcMain) as IpcMainHandle;
  ipcMain.handle = ((channel: string, listener: Parameters<IpcMainHandle>[1]) => {
    return originalHandle(channel, async (event, ...args) => {
      try {
        return await listener(event, ...args);
      } catch (error) {
        log.error(`[ipc:${channel}] handler failed`, error);
        if (!isIssueReported(error)) issueStore.add(ipcFailureIssue(channel, error, args));
        throw error;
      }
    });
  }) as IpcMainHandle;
}
