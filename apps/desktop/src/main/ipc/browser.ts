import { ipcMain } from 'electron';
import type Store from 'electron-store';
import { IPC } from '../../shared/channels.js';
import type {
  ChatBrowserBoundsRequest,
  ChatBrowserDetachRequest,
  ChatBrowserFindRequest,
  ChatBrowserNavigateRequest,
  ChatBrowserOpenRequest,
  ChatBrowserRegisterRequest,
  ChatBrowserStopFindRequest,
  ChatBrowserZoomRequest,
} from '../../shared/browser-surface-types.js';
import {
  isChromeCookieImportSupported,
  type BrowserCookieImportState,
  type ChromeCookieImportResult,
} from '../../shared/profile-types.js';
import type { DesktopStoreSchema } from '../config/store.js';
import type { ChatBrowserService } from '../services/browser/ChatBrowserService.js';
import type { BrowserLibraryService } from '../services/browser/BrowserLibraryService.js';
import type { BrowserLibraryUpdate } from '../../shared/browser-library-types.js';

export function registerChatBrowserIpc(
  browsers: ChatBrowserService,
  store: Store<DesktopStoreSchema>,
  library: BrowserLibraryService,
): void {
  ipcMain.handle(IPC.chatBrowserOpen, (_event, request: ChatBrowserOpenRequest) => browsers.openVisible(request));
  ipcMain.handle(IPC.browserLibraryGet, () => library.snapshot());
  ipcMain.handle(IPC.browserLibraryUpdate, (_event, request: BrowserLibraryUpdate) => library.update(request));
  ipcMain.handle(IPC.chatBrowserRegister, (_event, request: ChatBrowserRegisterRequest) =>
    browsers.registerNativeView(request));
  ipcMain.handle(IPC.chatBrowserBounds, (_event, request: ChatBrowserBoundsRequest) =>
    browsers.updateNativeBounds(request));
  ipcMain.handle(IPC.chatBrowserNavigate, (_event, request: ChatBrowserNavigateRequest) =>
    browsers.navigate(request));
  ipcMain.handle(IPC.chatBrowserFocus, (_event, request: Pick<ChatBrowserBoundsRequest, 'browserId' | 'rendererInstanceId'>) => browsers.focus(request));
  ipcMain.handle(IPC.chatBrowserBack, (_event, { browserId }: { browserId: string }) =>
    browsers.goBack(browserId));
  ipcMain.handle(IPC.chatBrowserForward, (_event, { browserId }: { browserId: string }) =>
    browsers.goForward(browserId));
  ipcMain.handle(IPC.chatBrowserReload, (_event, { browserId }: { browserId: string }) =>
    browsers.reload(browserId));
  ipcMain.handle(IPC.chatBrowserStop, (_event, { browserId }: { browserId: string }) =>
    browsers.stop(browserId));
  ipcMain.handle(IPC.chatBrowserSetZoom, (_event, request: ChatBrowserZoomRequest) =>
    browsers.setZoom(request));
  ipcMain.handle(IPC.chatBrowserFind, (_event, request: ChatBrowserFindRequest) =>
    browsers.find(request));
  ipcMain.handle(IPC.chatBrowserStopFind, (_event, request: ChatBrowserStopFindRequest) =>
    browsers.stopFind(request));
  ipcMain.handle(IPC.chatBrowserCaptureScreenshot, (_event, { browserId }: { browserId: string }) =>
    browsers.captureScreenshot(browserId));
  ipcMain.handle(IPC.chatBrowserDetach, (_event, request: ChatBrowserDetachRequest) =>
    browsers.detachNativeView(request));
  ipcMain.handle(IPC.chatBrowserDestroyPane, (_event, { paneId }: { paneId: string }) =>
    browsers.destroyPane(paneId));

  ipcMain.handle(IPC.importChromeCookies, async (): Promise<ChromeCookieImportResult> => {
    // The UI hides this where it cannot work; refuse here too so the capability
    // is genuinely absent rather than merely unadvertised.
    if (!isChromeCookieImportSupported(process.platform)) {
      return {
        ok: false,
        status: 'unsupported',
        source: 'chrome',
        imported: 0,
        skipped: 0,
        failed: 0,
        error: 'Importing Chrome cookies is not supported on this platform.',
      };
    }
    const result = await browsers.importChromeCookies();
    // A successful (or partial) import retires the banner permanently.
    if (result.imported > 0) {
      const current = store.get('browserCookieImport') ?? {};
      store.set('browserCookieImport', { ...current, importedAt: Date.now() });
    }
    return result;
  });

  ipcMain.handle(IPC.getBrowserCookieImportState, (): BrowserCookieImportState => {
    const state = store.get('browserCookieImport');
    return {
      imported: Boolean(state?.importedAt),
      dismissed: Boolean(state?.dismissedAt),
    };
  });

  ipcMain.handle(IPC.dismissBrowserCookieBanner, (): void => {
    const current = store.get('browserCookieImport') ?? {};
    store.set('browserCookieImport', { ...current, dismissedAt: Date.now() });
  });
}
