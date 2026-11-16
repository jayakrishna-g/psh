import type { BrowserWindow } from 'electron';
import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type {
  AppIssueActionId,
  AppIssueActionResult,
  AppIssueInput,
} from '../../shared/app-issues.js';
import type { ActionHandler } from './action-handlers.js';
import { dispatchAction } from './action-handlers.js';
import type { IssueStore } from './issue-store.js';

type RunActionRequest = {
  id: AppIssueActionId;
  issueId?: string | null;
  payload?: Record<string, unknown>;
};

export function registerIssueIpcBridge(
  issueStore: IssueStore,
  getWindow: () => BrowserWindow | null,
  /**
   * The action-handler registry (built in `main/index.ts` once all services
   * exist). Passed in lazily because the registry depends on the orchestrator
   * which is constructed alongside the issue store.
   */
  getActionHandlers: () => Readonly<Record<AppIssueActionId, ActionHandler>>,
): void {
  issueStore.subscribe((event) => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    win.webContents.send(IPC.appIssueEvent, event);
  });

  ipcMain.handle(IPC.appIssueList, () => issueStore.list());
  ipcMain.handle(IPC.appIssueDismiss, (_event, { id }: { id: string }) => issueStore.dismiss(id));
  ipcMain.handle(IPC.appIssueClear, () => issueStore.clear());
  ipcMain.handle(IPC.appIssueReport, (_event, input: AppIssueInput) => issueStore.add(input));
  ipcMain.handle(
    IPC.appIssueRunAction,
    async (_event, request: RunActionRequest): Promise<AppIssueActionResult> => {
      return dispatchAction(getActionHandlers(), request.id, {
        issueId: request.issueId ?? null,
        payload: request.payload ?? {},
      });
    },
  );
}
