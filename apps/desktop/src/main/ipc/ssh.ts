import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import { defaultSSHConfigPath } from '../ssh/config.js';
import {
  parseAddRemoteWorkspaceRequest,
  parseListSshHostsRequest,
  parseRenameRemoteWorkspaceRequest,
  parseUpdateRemoteWorkspaceRequest,
  parseSshIdRequest,
  parseSshPickerConnectRequest,
  parseSshPickerSaveRequest,
  parseSshSessionIdRequest,
} from '../ssh/ipc-validation.js';
import type { SSHService } from '../ssh/service.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import { projectSettingsSyncFor } from '../services/project-settings.js';

export function registerSshIpc(orchestrator: Orchestrator, sshService: SSHService): void {
  // Name and look also land in the project's settings.json on its host.
  const projectSettings = projectSettingsSyncFor(orchestrator);

  ipcMain.handle(IPC.getDefaultSshConfigPath, () => {
    return defaultSSHConfigPath();
  });
  ipcMain.handle(IPC.listSshHosts, (_e, request: unknown) => {
    const { configPath } = parseListSshHostsRequest(request);
    return sshService.loadHosts(configPath);
  });
  ipcMain.handle(IPC.selectSshConfigFile, () => {
    return sshService.selectConfigFile();
  });

  ipcMain.handle(IPC.addRemoteWorkspace, (_e, request: unknown) => {
    return sshService.addWorkspace(parseAddRemoteWorkspaceRequest(request));
  });
  ipcMain.handle(IPC.renameRemoteWorkspace, async (_e, request: unknown) => {
    const { id, label } = parseRenameRemoteWorkspaceRequest(request);
    const workspace = sshService.renameWorkspace(id, label);
    await orchestrator.handleRemoteWorkspaceRenamed(workspace.id, workspace.label);
    void projectSettings.write(workspace.id, workspace);
    return workspace;
  });
  ipcMain.handle(IPC.updateRemoteWorkspace, async (_e, request: unknown) => {
    const { id, patch } = parseUpdateRemoteWorkspaceRequest(request);
    const workspace = sshService.updateWorkspace(id, patch);
    if (patch.label !== undefined) {
      await orchestrator.handleRemoteWorkspaceRenamed(workspace.id, workspace.label);
    }
    void projectSettings.write(workspace.id, workspace);
    return workspace;
  });
  ipcMain.handle(IPC.removeRemoteWorkspace, (_e, request: unknown) =>
    sshService.removeWorkspace(parseSshIdRequest(request).id));
  ipcMain.handle(IPC.listRemoteWorkspaces, () => {
    const workspaces = sshService.listWorkspaces();
    projectSettings.backfillOnce(workspaces);
    return workspaces;
  });
  ipcMain.handle(IPC.listRemoteHosts, () => sshService.listHosts());
  ipcMain.handle(IPC.readRemoteHostConnectionLog, (_e, request: unknown) => {
    return sshService.readHostConnectionLog(parseSshIdRequest(request).id);
  });

  ipcMain.handle(IPC.connectRemoteHost, async (_e, request: unknown) => {
    const { id } = parseSshIdRequest(request);
    if (!orchestrator.isSshAvailable()) {
      throw new Error('Local runtime must be authenticated before connecting SSH hosts.');
    }
    return sshService.connectHost(id);
  });
  ipcMain.handle(IPC.checkRemoteHostHealth, async (_e, request: unknown) => {
    const { id } = parseSshIdRequest(request);
    if (!orchestrator.isSshAvailable()) {
      return { healthy: false };
    }
    return sshService.checkHostHealth(id);
  });
  ipcMain.handle(IPC.disconnectRemoteHost, (_e, request: unknown) =>
    sshService.disconnectHost(parseSshIdRequest(request).id),
  );

  ipcMain.handle(IPC.connectRemoteWorkspace, async (_e, request: unknown) => {
    const { id } = parseSshIdRequest(request);
    if (!orchestrator.isSshAvailable()) {
      throw new Error('Local runtime must be authenticated before connecting SSH workspaces.');
    }
    const {
      config,
      hostId,
      runtimeUrl,
      runtimeTransportToken,
      generation,
      workspaceIds,
    } = await sshService.connectWorkspace(id);

    return {
      workspaceId: config.id,
      hostId,
      runtimeUrl,
      runtimeTransportToken,
      generation,
      workspaceIds,
    };
  });
  ipcMain.handle(IPC.disconnectRemoteWorkspace, (_e, request: unknown) =>
    sshService.disconnectWorkspace(parseSshIdRequest(request).id),
  );

  ipcMain.handle(IPC.sshPickerConnect, async (_e, request: unknown) => {
    if (!orchestrator.isSshAvailable()) {
      throw new Error('Local runtime must be authenticated before connecting SSH workspaces.');
    }
    return sshService.connectPickerSession(parseSshPickerConnectRequest(request));
  });
  ipcMain.handle(IPC.sshPickerSave, async (_e, request: unknown) => {
    if (!orchestrator.isSshAvailable()) {
      throw new Error('Local runtime must be authenticated before saving SSH workspaces.');
    }
    return sshService.savePickerSession(parseSshPickerSaveRequest(request));
  });
  ipcMain.handle(IPC.sshPickerDispose, (_e, request: unknown) =>
    sshService.disposePickerSession(parseSshSessionIdRequest(request).sessionId),
  );
}
