import { ipcMain, session as electronSession } from 'electron';
import log from 'electron-log/main.js';
import { IPC } from '../../shared/channels.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import {
  AUTH_COOKIE_NAME,
  WEBCLIENT_SESSION_PARTITION,
  buildWebClientAuthCookie,
  isSameWebClientOrigin,
  parseWebClientOrigin,
} from './auth-bridge-cookie.js';

type PrepareWebClientSessionResult = {
  ok: boolean;
  error?: string;
};

/**
 * Replace the embedded web-client's session cookie with the current access
 * token, if the web-client was opened with one. Supabase access tokens are
 * short-lived and only the local runtime refreshes them, so the cookie is
 * renewed here after each refresh.
 */
export async function refreshWebClientAuthCookie(orchestrator: Orchestrator): Promise<void> {
  if (!orchestrator.isCloudConnected()) return;
  const webClientUrl = orchestrator.getWebClientUrl();
  const origin = webClientUrl ? parseWebClientOrigin(webClientUrl) : null;
  if (!webClientUrl || !origin) return;
  const cookies = electronSession.fromPartition(WEBCLIENT_SESSION_PARTITION).cookies;
  const existing = await cookies.get({ url: origin.origin, name: AUTH_COOKIE_NAME });
  if (existing.length === 0) return;
  const token = await orchestrator.getSessionToken();
  const cookie = token ? buildWebClientAuthCookie(webClientUrl, token) : null;
  if (!cookie) return;
  await cookies.set(cookie);
}

export function registerAuthBridgeIpc(orchestrator: Orchestrator): void {
  ipcMain.handle(
    IPC.prepareWebClientSession,
    async (_event, webClientUrl: string): Promise<PrepareWebClientSessionResult> => {
      const requestedOrigin = parseWebClientOrigin(webClientUrl);
      if (!requestedOrigin) {
        return { ok: false, error: 'Invalid web-client URL.' };
      }
      // The web client is a Cairnly Cloud feature; it gets a session cookie only
      // while the user is connected to Cairnly Cloud.
      if (!orchestrator.isCloudConnected()) {
        return { ok: false, error: 'Connect to Cairnly Cloud to use the web client.' };
      }

      const configuredWebClientUrl = orchestrator.getWebClientUrl();
      const configuredOrigin = configuredWebClientUrl
        ? parseWebClientOrigin(configuredWebClientUrl)
        : null;
      if (!configuredWebClientUrl || !configuredOrigin) {
        return { ok: false, error: 'Web-client URL is not configured.' };
      }
      if (!isSameWebClientOrigin(webClientUrl, configuredWebClientUrl)) {
        return { ok: false, error: 'Requested web-client origin is not allowed.' };
      }

      const token = await orchestrator.getSessionToken();
      if (!token) return { ok: false, error: 'Cairnly Cloud session is unavailable.' };

      try {
        const cookie = buildWebClientAuthCookie(configuredWebClientUrl, token);
        if (!cookie) return { ok: false, error: 'Invalid web-client URL.' };
        await electronSession.fromPartition(WEBCLIENT_SESSION_PARTITION).cookies.set(cookie);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error('[prepare-web-client-session] failed:', message);
        return { ok: false, error: message };
      }
    },
  );
}
