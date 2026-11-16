import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import { sshTunnelManager } from '../ssh/tunnel-manager.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import { desktopHttp } from '../net/desktop-fetch.js';

export function registerDeveloperIpc(orchestrator: Orchestrator): void {
  ipcMain.handle(IPC.getDebugInfo, () => orchestrator.getDebugInfo());
  ipcMain.handle(IPC.retryNetworkCheck, () => orchestrator.retryNetworkCheck());

  ipcMain.handle(IPC.getRuntimeHealth, async () => {
    const runtimeUrl = orchestrator.getDebugInfo().runtime.runtimeUrl;
    if (!runtimeUrl) return null;
    try {
      const res = await desktopHttp(`${runtimeUrl}/health`);
      return await res.json();
    } catch {
      return null;
    }
  });

  ipcMain.handle(IPC.getSshTunnelInfo, () => sshTunnelManager.getAll());

  // Runtime restart / repair are no longer exposed via direct IPC — the
  // renderer dispatches `runtime.restart` / `runtime.repair` through the
  // unified `appIssueRunAction` channel, which calls the orchestrator's
  // `restartRuntimeFromUser` / `repairRuntimeFromUser` from main directly.

  // Renderer reports version incompatibility — route to main-owned handler
  // so the update-required state is durable (not cleared by the next desktop-state push).
  ipcMain.on(IPC.reportVersionIncompatible, (_event, payload: { message?: string }) => {
    const msg = typeof payload?.message === 'string' ? payload.message : 'Your app is out of date. Please update to continue.';
    void orchestrator.handleVersionIncompatibleFromRenderer(msg);
  });
}
