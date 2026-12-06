import { ipcMain } from 'electron';
import type Store from 'electron-store';
import type { WorkspaceSummary } from 'cairnly-runtime-bindings/types';

import { IPC } from '../../shared/channels.js';
import type { StoredRemoteWorkspace } from '../config/store.js';
import { WorktreeWorkspaceLifecycle } from '../services/git/worktree-workspace.js';
import { RuntimeHostGitTransport } from '../services/git/runtime.js';
import type { SSHService } from '../ssh/service.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import {
  parseAttachWorktreeWorkspaceIpc,
  parseCreateWorktreeWorkspaceIpc,
} from './worktree-workspace-input.js';
import type { DesktopStoreSchema } from '../config/store.js';
import { supersedePendingWorkspaceOpen } from '../workspaces/workspace-open-state.js';
import { projectSettingsSyncFor } from '../services/project-settings.js';

export function registerWorktreeWorkspaceIpc(
  orchestrator: Orchestrator,
  sshService: SSHService,
  store: Store<DesktopStoreSchema>,
): void {
  const lifecycle = new WorktreeWorkspaceLifecycle(
    orchestrator, new RuntimeHostGitTransport(orchestrator, sshService), sshService,
    console.warn, projectSettingsSyncFor(orchestrator),
  );

  ipcMain.handle(
    IPC.createWorktreeWorkspace,
    async (_event, payload: unknown): Promise<WorkspaceSummary | StoredRemoteWorkspace> => {
      const { sourceWorkspaceId, request, owner } = parseCreateWorktreeWorkspaceIpc(payload);
      const result = await lifecycle.create(sourceWorkspaceId, request, owner);
      supersedePendingWorkspaceOpen(store);
      return result;
    },
  );

  // Adopting a worktree the Runtime made on its own -- a scheduled task's
  // checkout. No pending workspace open to supersede: nothing was opened,
  // this only gives an existing folder the navigation record it never got.
  ipcMain.handle(
    IPC.attachWorktreeWorkspace,
    async (_event, payload: unknown): Promise<WorkspaceSummary | StoredRemoteWorkspace> => {
      const { sourceWorkspaceId, workspaceRoot, label, owner } =
        parseAttachWorktreeWorkspaceIpc(payload);
      return lifecycle.attach(sourceWorkspaceId, workspaceRoot, label, owner);
    },
  );
}
