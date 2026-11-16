import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { ClientInstallationId } from '../../shared/client-installations-types.js';
import {
  installClientInstallation,
  listClientInstallations,
} from '../services/client-installations.js';

export function registerClientInstallationsIpc(): void {
  ipcMain.handle(IPC.listClientInstallations, () => listClientInstallations());
  ipcMain.handle(
    IPC.installClientInstallation,
    (_event, { id }: { id: ClientInstallationId }) => installClientInstallation(id),
  );
}
