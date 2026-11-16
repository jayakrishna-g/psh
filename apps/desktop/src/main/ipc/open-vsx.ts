import { ipcMain, net } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { OpenVsxFetchRequest } from '../../shared/open-vsx.js';
import { fetchOpenVsx } from '../services/open-vsx-fetch.js';

/** The Open VSX theme search's only network access (see services/open-vsx-fetch). */
export function registerOpenVsxIpc(): void {
  ipcMain.handle(IPC.openVsxFetch, (_event, request: OpenVsxFetchRequest) =>
    fetchOpenVsx(
      { url: String(request?.url ?? ''), method: request?.method === 'HEAD' ? 'HEAD' : 'GET' },
      (options) => net.request(options),
    ),
  );
}
