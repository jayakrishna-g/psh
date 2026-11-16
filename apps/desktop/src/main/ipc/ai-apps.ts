import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import {
  detectAiApps,
  getInstalledAppsForAlias,
  installMcpToApps,
  readAppMcpConfig,
  uninstallMcpFromApp,
  type AiAppId,
  type McpServerEntry,
} from '../services/ai-apps.js';

export function registerAiAppsIpc(): void {
  ipcMain.handle(IPC.detectAiApps, () => detectAiApps());
  ipcMain.handle(IPC.readAppMcpConfig, (_e, { appId }: { appId: AiAppId }) =>
    readAppMcpConfig(appId),
  );
  ipcMain.handle(
    IPC.installMcpToApps,
    (
      _e,
      { appIds, alias, entry }: { appIds: AiAppId[]; alias: string; entry: McpServerEntry },
    ) => installMcpToApps(appIds, alias, entry),
  );
  ipcMain.handle(
    IPC.uninstallMcpFromApp,
    (_e, { appId, alias }: { appId: AiAppId; alias: string }) => uninstallMcpFromApp(appId, alias),
  );
  ipcMain.handle(IPC.getInstalledAppsForAlias, (_e, { alias }: { alias: string }) =>
    getInstalledAppsForAlias(alias),
  );
}
