import { app, dialog, ipcMain } from 'electron';
import log from 'electron-log/main.js';
import { join } from 'node:path';
import { variant } from 'cairnly-runtime-bindings/node';
import type Store from 'electron-store';
import { IPC } from '../../shared/channels.js';
import {
  isRemoteWorkspace,
  type DesktopStoreSchema,
} from '../config/store.js';
import { desktopClientVersion } from '../config/version.js';
import { normalizeIssue } from '../issues/issue-normalizer.js';
import type { IssueStore } from '../issues/issue-store.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import type { GitServices } from '../services/git.js';
import type { DeleteLocalWorkspaceRequest } from '../../shared/workspace-types.js';
import { parseWorkspaceEditPatch } from '../../shared/workspace-appearance.js';
import { selectScratchpadFolder } from './scratchpad-folder-selection.js';
import { folderPickerDefaultPath, rememberRecentFolder } from '../workspaces/recent-folders.js';
import { isWorkspaceArchivedError } from '../workspaces/archived-workspace.js';
import { supersedePendingWorkspaceOpen } from '../workspaces/workspace-open-state.js';
import { projectSettingsSyncFor } from '../services/project-settings.js';
import { reconcileStoredSpaces } from '../spaces/space-store.js';

export function registerWorkspaceIpc(
  orchestrator: Orchestrator,
  store: Store<DesktopStoreSchema>,
  issueStore: IssueStore,
  git: GitServices,
): void {
  // Name and look also land in the project's runtime-owned settings.json.
  const projectSettings = projectSettingsSyncFor(orchestrator);

  ipcMain.handle(IPC.selectFolder, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      defaultPath: await folderPickerDefaultPath(store),
    });
    if (result.canceled || result.filePaths.length === 0) return null;

    const folder = result.filePaths[0];
    rememberRecentFolder(store, folder);
    return folder;
  });

  ipcMain.handle(
    IPC.selectScratchpadFolder,
    async (_event, payload: { workspaceId?: unknown }) => selectScratchpadFolder(
      orchestrator,
      payload?.workspaceId,
      async () => dialog.showOpenDialog({
        properties: ['openDirectory'],
        defaultPath: await folderPickerDefaultPath(store),
      }),
    ),
  );

  ipcMain.handle(IPC.getRecentFolders, () => store.get('recentFolders') ?? []);
  ipcMain.handle(IPC.getCurrentFolder, () => store.get('currentFolder') ?? null);

  ipcMain.handle(IPC.ensureAppRuntime, async () => orchestrator.retryRuntimeStartupFromUser());
  ipcMain.handle(IPC.getClientIdentity, () => ({
    name: 'desktop',
    version: desktopClientVersion(),
    variant: variant.variant,
  }));
  ipcMain.handle(IPC.getWebClientBridgePreloadPath, () =>
    `file://${join(app.getAppPath(), 'out', 'preload', 'webclient.js').replace(/\\/g, '/')}`,
  );

  ipcMain.handle(IPC.restoreLastActiveWorkspace, async () => {
    const pendingOpenWorkspacePath = store.get('pendingOpenWorkspacePath');
    const spaces = reconcileStoredSpaces(store);
    const activeSpace = spaces.find((space) => space.id === store.get('lastActiveSpaceId'));
    const lastActiveWorkspaceId = activeSpace?.lastActiveWorkspaceId;
    // An empty Space is a real selection, not permission to reopen a local folder.
    if (!pendingOpenWorkspacePath && !lastActiveWorkspaceId) return { status: 'restored' as const };

    const workspace = pendingOpenWorkspacePath
      ? null
      : store.get('workspaces').find((item) => item.id === lastActiveWorkspaceId);
    if (!pendingOpenWorkspacePath && !workspace) return { status: 'not_found' as const };

    // Remote hosts reconnect after the renderer has loaded. Returning here
    // keeps an unavailable machine completely off the app-start hot path.
    if (workspace && isRemoteWorkspace(workspace)) {
      return { status: 'deferred' as const, workspaceId: workspace.id };
    }

    const bootstrap = await orchestrator.ensureAppRuntime();
    if (!bootstrap.authenticated) {
      return { status: 'failed' as const, error: 'The Cairnly runtime is not ready.' };
    }

    const workspacePath = pendingOpenWorkspacePath ?? workspace!.workspaceRoot;
    try {
      rememberRecentFolder(store, workspacePath);
      // A pending `cairnly <folder>` open is the user's explicit choice; reopening
      // the last project at startup must not undo an archive made elsewhere.
      const result = await orchestrator.initializeForWorkspace(workspacePath, false, null, {
        restoreArchived: Boolean(pendingOpenWorkspacePath),
      });
      if (pendingOpenWorkspacePath) store.set('pendingOpenWorkspacePath', null);
      return { status: 'restored' as const, workspaceId: result.workspaceId };
    } catch (error) {
      if (!pendingOpenWorkspacePath && isWorkspaceArchivedError(error)) {
        // Now in the recycle bin. The renderer's fallback must not reopen it.
        if (store.get('currentFolder') === workspacePath) store.set('currentFolder', null);
        return { status: 'not_found' as const };
      }
      const message = error instanceof Error ? error.message : String(error);
      const restoreKey = pendingOpenWorkspacePath ?? lastActiveWorkspaceId;
      log.error(`[restore-last-active-workspace] Failed to restore ${restoreKey}:`, error);
      issueStore.add(normalizeIssue(error, {
        dedupeKey: `ipc:${IPC.restoreLastActiveWorkspace}:${restoreKey}`,
        source: 'ipc',
        title: 'Could not restore workspace',
        retryable: true,
        details: {
          channel: IPC.restoreLastActiveWorkspace,
          workspaceId: lastActiveWorkspaceId,
          workspacePath: pendingOpenWorkspacePath,
        },
      }));
      return { status: 'failed' as const, error: message };
    }
  });

  ipcMain.handle(IPC.listLocalWorkspaces, () => {
    const workspaces = orchestrator.listLocalWorkspaces();
    projectSettings.backfillOnce(workspaces);
    return workspaces;
  });
  ipcMain.handle(IPC.reconcileManagerWorkspaces, () => orchestrator.reconcileManagerWorkspaces());
  ipcMain.handle(IPC.openChatDeepLink, (_event, request) => orchestrator.resolveChatDeepLink(request));
  ipcMain.handle(
    IPC.renameLocalWorkspace,
    async (_event, { workspaceId, label }: { workspaceId: string; label: string }) => {
      const workspace = await orchestrator.renameLocalWorkspace(workspaceId, label);
      void projectSettings.write(workspaceId, workspace);
      return workspace;
    },
  );
  ipcMain.handle(
    IPC.updateLocalWorkspace,
    async (_event, { workspaceId, patch }: { workspaceId: string; patch: unknown }) => {
      const workspace = await orchestrator.updateLocalWorkspace(workspaceId, parseWorkspaceEditPatch(patch));
      void projectSettings.write(workspaceId, workspace);
      return workspace;
    },
  );
  ipcMain.handle(
    IPC.deleteLocalWorkspace,
    async (
      _event,
      {
        workspaceId,
        request,
      }: { workspaceId: string; request?: DeleteLocalWorkspaceRequest },
    ) => orchestrator.deleteLocalWorkspace(workspaceId, { force: request?.force }),
  );
  ipcMain.handle(IPC.listRemovedLocalWorkspaces, () => orchestrator.listRemovedLocalWorkspaces());
  ipcMain.handle(
    IPC.restoreRemovedLocalWorkspace,
    (_event, { workspaceId }: { workspaceId: string }) => orchestrator.restoreRemovedLocalWorkspace(workspaceId),
  );
  ipcMain.handle(
    IPC.purgeRemovedLocalWorkspace,
    (_event, { workspaceId }: { workspaceId: string }) => orchestrator.purgeRemovedLocalWorkspace(workspaceId),
  );
  ipcMain.handle(
    IPC.followMovedWorkspace,
    (_event, { workspaceId }: { workspaceId: string }) => orchestrator.followMovedWorkspace(workspaceId),
  );
  ipcMain.handle(IPC.listWorkspaceMoves, () => orchestrator.listWorkspaceMoves());
  ipcMain.handle('get-platform', () => process.platform);

  ipcMain.handle(IPC.initWorkspace, async (_event, request: string | { workspacePath: string; label?: string | null; restoreArchived?: boolean }) => {
    const workspacePath = typeof request === 'string' ? request : request.workspacePath;
    const label = typeof request === 'string' ? null : request.label ?? null;
    // Only a folder the user just chose may undo an archive made elsewhere,
    // never the renderer's startup fallback to the last folder.
    const restoreArchived = typeof request !== 'string' && request.restoreArchived === true;
    rememberRecentFolder(store, workspacePath);
    const result = await orchestrator.initializeForWorkspace(workspacePath, false, label, { restoreArchived });
    supersedePendingWorkspaceOpen(store);
    const workspace = orchestrator.listLocalWorkspaces().find((item) => item.id === result.workspaceId);
    if (workspace) void projectSettings.write(workspace.id, workspace);
    return result;
  });

  ipcMain.handle(
    IPC.activateWorkspace,
    async (_event, { workspaceId }: { workspaceId: string | null }) => {
      const previouslyActiveWorkspaceId = store.get('lastActiveWorkspaceId');
      const result = await orchestrator.activateWorkspace(workspaceId);
      if (
        result
        && result.workspaceId !== previouslyActiveWorkspaceId
        && store.get('lastActiveWorkspaceId') === result.workspaceId
      ) {
        supersedePendingWorkspaceOpen(store);
      }
      return result;
    },
  );
  ipcMain.handle(
    IPC.getWorkspaceSession,
    async (_event, { workspaceId }: { workspaceId: string }) => {
      return orchestrator.getWorkspaceSession(workspaceId);
    },
  );

  ipcMain.on(IPC.uiMessage, (_event, message) => {
    orchestrator
      .handleMessage(message)
      .catch((err) => {
        log.error(`[ipc] handleMessage failed:`, err);
        issueStore.add(normalizeIssue(err, {
          dedupeKey: `ipc:${IPC.uiMessage}:${message?.type ?? 'unknown'}`,
          source: 'ipc',
          title: 'Desktop message failed',
          retryable: true,
          details: { channel: IPC.uiMessage, messageType: message?.type },
        }));
      });
  });

  // openInVscode, openExternalUrl, revealPath — moved to editors.ts / shell.ts
  // for SRP. workspace.ts keeps only workspace-lifecycle handlers.
}
