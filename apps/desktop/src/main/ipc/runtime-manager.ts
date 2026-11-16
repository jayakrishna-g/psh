import { app, ipcMain } from 'electron';
import type Store from 'electron-store';
import { join } from 'node:path';
import { IPC } from '../../shared/channels.js';
import type {
  AutostartStatus,
  RuntimeHostControlAction,
} from '../../shared/runtime-host-types.js';
import type { AutostartController } from '../app/autostart.js';
import type { DesktopStoreSchema } from '../config/store.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import {
  listDesktopLogFiles,
  listRuntimeInstances,
  listRuntimeLogFiles,
  readLogTail,
  readRuntimeManagerLog,
} from '../services/runtime-manager.js';
import { runtimeHomePaths } from '../runtime/runtime-paths.js';
import { DESKTOP_LOG_FILE_NAME, isDesktopLogFileName } from '../app/log-files.js';

function desktopLogDir(): string {
  return join(runtimeHomePaths().logDir, 'desktop');
}

export function registerRuntimeManagerIpc(deps: {
  orchestrator: Orchestrator;
  autostartController: AutostartController;
  store: Store<DesktopStoreSchema>;
}): void {
  ipcMain.handle(IPC.runtimeManagerList, () => listRuntimeInstances());

  ipcMain.handle(
    IPC.runtimeManagerReadLog,
    async (
      _event,
      payload: { instanceId?: unknown; log?: unknown; fileName?: unknown },
    ) => {
      const instanceId = typeof payload?.instanceId === 'string' ? payload.instanceId : '';
      const log = typeof payload?.log === 'string' && payload.log ? payload.log : 'runtime.log';
      if (!instanceId) {
        throw new Error('Runtime instance id is required.');
      }
      const fileName = typeof payload?.fileName === 'string' && payload.fileName ? payload.fileName : undefined;
      return readRuntimeManagerLog(instanceId, log, fileName);
    },
  );

  ipcMain.handle(
    IPC.runtimeManagerListLogFiles,
    (_event, payload: { instanceId?: unknown; log?: unknown }) => {
      const instanceId = typeof payload?.instanceId === 'string' ? payload.instanceId : '';
      if (!instanceId || typeof payload?.log !== 'string' || !payload.log) {
        throw new Error('Runtime instance id and log are required.');
      }
      return listRuntimeLogFiles(instanceId, payload.log);
    },
  );

  ipcMain.handle(IPC.runtimeManagerListDesktopLogs, () => listDesktopLogFiles(desktopLogDir()));

  ipcMain.handle(IPC.runtimeManagerReadElectronLog, (_event, payload?: { fileName?: unknown }) => {
    const fileName = isDesktopLogFileName(payload?.fileName) ? payload.fileName : DESKTOP_LOG_FILE_NAME;
    return readLogTail(join(desktopLogDir(), fileName));
  });

  ipcMain.handle(IPC.runtimeHostOverview, async () => {
    const runtime = await deps.orchestrator.getRuntimeHostStatus();
    let autostart: AutostartStatus;
    try {
      autostart = await deps.autostartController.status();
    } catch (error) {
      autostart = {
        supported: true,
        registered: false,
        enabled: false,
        requiresApproval: false,
        pathMismatch: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      runtime,
      autostart,
      startAtLoginDesired: deps.store.get('startAtLogin'),
    };
  });

  ipcMain.handle(
    IPC.runtimeHostControl,
    async (_event, payload: { action?: RuntimeHostControlAction }) => {
      const action = payload?.action;
      if (action === 'start') await deps.orchestrator.startRuntimeFromUser();
      else if (action === 'stop') await deps.orchestrator.stopRuntimeFromUser();
      else if (action === 'restart') await deps.orchestrator.restartRuntimeFromUser();
      else throw new Error('Invalid runtime control action.');
      return await deps.orchestrator.getRuntimeHostStatus();
    },
  );

  ipcMain.handle(
    IPC.runtimeHostSetStartAtLogin,
    async (_event, payload: { enabled?: boolean }) => {
      if (typeof payload?.enabled !== 'boolean') {
        throw new Error('Start-at-login enabled flag is required.');
      }
      const status = await deps.autostartController.setEnabled(payload.enabled);
      deps.store.set('startAtLogin', payload.enabled);
      deps.store.set('startAtLoginInitialized', true);
      deps.store.set('autostartRegisteredVersion', app.getVersion());
      return status;
    },
  );
}
