import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { RouteService } from '../services/route/index.js';

export function registerRouteIpc(routeService: RouteService): void {
  // Sync IPC: preload reads this once, before React mounts, to decide the
  // router's initial route. Keep this synchronous — async would force the
  // renderer to render a placeholder and redirect, which is exactly what
  // this main-process-driven design avoids.
  ipcMain.on(IPC.getInitialRoute, (event) => {
    event.returnValue = routeService.getInitialRoute();
  });
}
