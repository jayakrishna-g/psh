/**
 * Shared state for the "import your Chrome cookies" banner.
 *
 * The banner is offered once: the main process persists whether the user has
 * imported or dismissed it, and this store mirrors that so every open browser
 * tab shows (and hides) it together, without each tab hitting IPC on its own.
 */

import { isChromeCookieImportSupported } from '@shared/profile-types';
import { getElectronAPI } from '@/lib/rpc';

export type CookieImportPhase = 'hidden' | 'prompt' | 'importing' | 'done' | 'error';

export type CookieImportBannerState = {
  phase: CookieImportPhase;
  /** i18n key for the current message (done/error phases), or null. */
  messageKey: string | null;
  /** Interpolation values for the message key (e.g. imported count). */
  messageVars?: Record<string, unknown>;
};

let state: CookieImportBannerState = { phase: 'prompt', messageKey: null };
let queryStarted = false;
const listeners = new Set<() => void>();

function set(next: CookieImportBannerState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function getCookieImportBannerState(): CookieImportBannerState {
  return state;
}

export function subscribeCookieImportBanner(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Resolve the initial phase from persisted state, once per session. */
export function ensureCookieImportBannerQueried(): void {
  if (queryStarted) return;
  queryStarted = true;
  if (!isChromeCookieImportSupported(getElectronAPI().platform)) {
    set({ phase: 'hidden', messageKey: null });
    return;
  }
  void getElectronAPI()
    .getBrowserCookieImportState()
    .then((persisted) => {
      if (persisted.imported || persisted.dismissed) {
        set({ phase: 'hidden', messageKey: null });
      }
    })
    .catch(() => set({ phase: 'hidden', messageKey: null }));
}

export async function runCookieImport(): Promise<void> {
  set({ phase: 'importing', messageKey: null });
  try {
    const result = await getElectronAPI().importChromeCookies();
    if (result.imported > 0) {
      set({
        phase: 'done',
        messageKey: 'browser_cookie_import_done',
        messageVars: { count: result.imported },
      });
      // The main process has already recorded the import; fade the banner out.
      window.setTimeout(() => {
        if (getCookieImportBannerState().phase === 'done') {
          set({ phase: 'hidden', messageKey: null });
        }
      }, 2500);
      return;
    }
    set({ phase: 'error', messageKey: errorKeyForStatus(result.status) });
  } catch {
    set({ phase: 'error', messageKey: 'browser_cookie_import_failed' });
  }
}

export function dismissCookieImportBanner(): void {
  set({ phase: 'hidden', messageKey: null });
  void getElectronAPI().dismissBrowserCookieBanner().catch(() => {});
}

function errorKeyForStatus(status: string): string {
  switch (status) {
    case 'not_found':
      return 'browser_cookie_import_not_found';
    case 'unsupported':
      return 'browser_cookie_import_unsupported';
    case 'error':
    case 'partial':
      return 'browser_cookie_import_none';
    default:
      return 'browser_cookie_import_failed';
  }
}
