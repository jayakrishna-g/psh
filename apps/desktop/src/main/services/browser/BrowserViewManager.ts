import { browserCommandForInput } from '../../../shared/browser-commands.js';
import { createRequire } from 'node:module';
import log from 'electron-log/main.js';
import contextMenu from 'electron-context-menu';
import type {
  BrowserWindow,
  NativeImage,
  Rectangle,
  Session,
  WebContents,
  WebContentsView,
} from 'electron';
import type {
  ChatBrowserBounds,
  ChatBrowserBoundsRequest,
  ChatBrowserCaptureScreenshotResult,
  ChatBrowserClickRequest,
  ChatBrowserElement,
  ChatBrowserElementsResult,
  ChatBrowserFindElementsRequest,
  ChatBrowserFillFormRequest,
  ChatBrowserFillFormResult,
  ChatBrowserConsoleEntry,
  ChatBrowserConsoleRequest,
  ChatBrowserConsoleResult,
  ChatBrowserDialogRecord,
  ChatBrowserFindRequest,
  ChatBrowserInspectRequest,
  ChatBrowserInspectResult,
  ChatBrowserNetworkEntry,
  ChatBrowserNetworkRequest,
  ChatBrowserNetworkResult,
  ChatBrowserHandleDialogRequest,
  ChatBrowserHandleDialogResult,
  ChatBrowserResizeRequest,
  ChatBrowserSelectOptionRequest,
  ChatBrowserQueryRequest,
  ChatBrowserNavigateRequest,
  ChatBrowserPressKeyRequest,
  ChatBrowserRegisterRequest,
  ChatBrowserScrollRequest,
  ChatBrowserSnapshotResult,
  ChatBrowserStopFindRequest,
  ChatBrowserSurface,
  ChatBrowserTypeRequest,
  ChatBrowserWaitForRequest,
  ChatBrowserWaitForResult,
  ChatBrowserZoomRequest,
} from '../../../shared/browser-surface-types.js';
import {
  BROWSER_ZOOM_STEPS,
  DEFAULT_BROWSER_ZOOM,
} from '../../../shared/browser-surface-types.js';
import type { ChromeCookieImportResult } from '../../../shared/profile-types.js';
import { IPC } from '../../../shared/channels.js';
import { forwardedKeyFromInput } from '../../../shared/forwarded-key.js';
import { isRecord } from '../../../shared/object-guards.js';
import { sleep, throwIfAborted } from '../../../shared/async.js';
import { BrowserCdpBridge, type DebuggableWebContents } from './BrowserCdpBridge.js';
import {
  CONSOLE_BUFFER_LIMIT,
  NETWORK_BUFFER_LIMIT,
  RingBuffer,
  consoleEntryFromApiCall,
  consoleEntryFromException,
  selectConsoleEntries,
  selectNetworkEntries,
} from './browser-diagnostics.js';
import { decideWindowOpen } from './window-open-policy.js';
import {
  createChatSwitcherRelay,
  isCloseActivePanelShortcut,
} from '../../app/panel-shortcuts.js';
import { simplifyAccessibilityNodes } from './accessibility-snapshot.js';
import { AGENT_HOLDER, BrowserViewLeases, PANEL_HOLDER } from './BrowserViewLeases.js';
import { BROWSER_PARTITION, importChromeCookiesIntoSession } from './chrome-cookie-importer.js';
import { DEFAULT_BROWSER_URL as DEFAULT_URL, looksLikeUrl, normalizeUrl } from '../../../shared/browser-url.js';
import type { BrowserLibraryService } from './BrowserLibraryService.js';

/**
 * How much console output and network metadata to keep per tab.
 *
 * Bounded because a chatty page would otherwise grow this without limit for the
 * life of the tab; the count of what was dropped is reported so a caller knows
 * it is looking at a tail rather than the whole story.
 */

/** Electron's `capturePage` error for a view that is not on screen. */
const OFF_SCREEN_CAPTURE_ERROR = /display surface not available/i;
/** CDP binding the page shim reports dialogs through. */
const DIALOG_BINDING = '__cairnlyDialogReport';
/** Where the shim keeps this tab's answer policy, inside the page. */
const DIALOG_STATE_KEY = '__cairnlyDialogState';

/**
 * Replaces the blocking dialog functions in the page's own world.
 *
 * Runs before page script, captures the report binding and then deletes the
 * global so the page cannot see it, and answers from a policy the host updates.
 */
const DIALOG_SHIM_SOURCE = `(() => {
  if (window[${JSON.stringify(DIALOG_STATE_KEY)}]) return;
  const report = window[${JSON.stringify(DIALOG_BINDING)}];
  try { delete window[${JSON.stringify(DIALOG_BINDING)}]; } catch (_) {}
  const state = { accept: false, promptText: null };
  Object.defineProperty(window, ${JSON.stringify(DIALOG_STATE_KEY)}, {
    value: state, enumerable: false, configurable: true, writable: false,
  });
  const announce = (type, message, answered) => {
    try { report(JSON.stringify({ type: type, message: String(message == null ? '' : message), answered: answered })); }
    catch (_) {}
  };
  window.alert = function (message) { announce('alert', message, true); };
  window.confirm = function (message) {
    const accept = state.accept === true;
    announce('confirm', message, accept);
    return accept;
  };
  window.prompt = function (message, defaultValue) {
    const accept = state.accept === true;
    announce('prompt', message, accept);
    if (!accept) return null;
    if (state.promptText != null) return String(state.promptText);
    return defaultValue == null ? '' : String(defaultValue);
  };
})()`;
const require = createRequire(import.meta.url);

type ElectronRuntime = typeof import('electron');

type BrowserViewRecord = {
  state: ChatBrowserSurface;
  /**
   * The native view the page paints into, or null when the page lives in a
   * renderer `<webview>` (see `ChatBrowserRegisterRequest.webContentsId`). With
   * no native view, the renderer owns placement, stacking and visibility, and
   * every bounds/attach/hide path here is a no-op.
   */
  view: WebContentsView | null;
  /** The page itself, whichever of the two hosts it. */
  contents: WebContents;
  parentWindow: BrowserWindow | null;
  lastBounds: ChatBrowserBounds | null;
  lastVisibleBounds: ChatBrowserBounds | null;
  appliedVisible: boolean;
  lastAppliedBoundsKey: string | null;
  rendererInstanceId: string;
  rendererMounted: boolean;
  boundsSequence: number;
  ownerWindow: BrowserWindow | null;
  /**
   * When this view last (re)registered, so a dock snapshot taken *before* it
   * existed cannot conclude its panel is gone. See `reconcilePane`.
   */
  registeredAt: number;
  /** The most recent dialog the page raised, as reported by the shim. */
  lastDialog: ChatBrowserDialogRecord | null;
  /** Console output and uncaught errors, newest last. Reset on navigation. */
  console: RingBuffer<ChatBrowserConsoleEntry>;
  /** Network metadata, newest last. Reset on navigation. */
  network: RingBuffer<ChatBrowserNetworkEntry>;
  /** In-flight requests by CDP requestId, so a response can be matched up. */
  networkInFlight: Map<string, { entry: ChatBrowserNetworkEntry; startedAt: number }>;
};

/** A bounded FIFO that remembers how much it threw away. */
type BrowserStateListener = (state: ChatBrowserSurface) => void;

/** The chat a popup-opening page belongs to, so its tab lands in that chat. */
export type BrowserTabOrigin = {
  workspaceId: string;
  chatId: string;
};

/**
 * Asked to turn a page's tab request into a side-panel tab.
 *
 * A callback rather than a direct call because opening a panel is the
 * renderer's job, reached through `ChatBrowserService`; the manager only owns
 * native views. Fire-and-forget — `setWindowOpenHandler` must answer
 * synchronously, so the tab appears a beat after the decision to allow it.
 */
export type BrowserTabRequestListener = (request: {
  workspaceId: string;
  chatId: string;
  url: string;
  background: boolean;
}) => void;
type BrowserRemovalListener = (browserId: string) => void;

export class BrowserViewManager {
  private readonly records = new Map<string, BrowserViewRecord>();
  private readonly pendingBounds = new Map<string, ChatBrowserBoundsRequest>();
  /** browserId -> number of agent tool calls currently in flight against it. */
  private readonly agentActivity = new Map<string, number>();
  private readonly windowsWithLifecycleHooks = new WeakSet<BrowserWindow>();
  /** Popup windows opened by embedded pages, so teardown can reap them. */
  private readonly popupWindows = new Set<BrowserWindow>();
  private browserSessionConfigured = false;
  private readonly electron: ElectronRuntime;
  private readonly cdp = new BrowserCdpBridge();
  /**
   * Who still wants each view. This is the ONLY route to teardown: a view is
   * destroyed when its last holder lets go, never because some caller decided
   * it looked abandoned.
   */
  private readonly leases = new BrowserViewLeases((browserId) => this.relinquish(browserId));

  constructor(
    private readonly getWindow: () => BrowserWindow | null,
    private readonly onState: BrowserStateListener,
    private readonly onRemove: BrowserRemovalListener = () => {},
    private readonly onTabRequested?: BrowserTabRequestListener,
    private readonly library?: BrowserLibraryService,
  ) {
    this.electron = loadElectron();
    // The renderer moves nativeTheme with the app's theme (window-theme.ts).
    this.electron.nativeTheme.on('updated', () => {
      for (const record of this.records.values()) this.applyPageTheme(record);
    });
  }

  /**
   * Pages follow the app's light or dark. prefers-color-scheme already does,
   * through nativeTheme; this darkens the pages that never read it, the way
   * Chrome's auto dark mode does. Pages that declare a dark scheme of their
   * own are left as they are.
   */
  private applyPageTheme(record: BrowserViewRecord): void {
    if (record.contents.isDestroyed()) return;
    const enabled = this.electron.nativeTheme.shouldUseDarkColors;
    void this.cdp.sendCommand(record.contents, 'Emulation.setAutoDarkModeOverride', { enabled })
      .catch((error: unknown) => log.warn('[chat-browser] page theme failed', {
        browserId: record.state.browserId,
        error: error instanceof Error ? error.message : String(error),
      }));
  }

  register(request: ChatBrowserRegisterRequest): ChatBrowserSurface {
    const stale = this.records.get(request.browserId);
    if (stale && request.webContentsId !== undefined && stale.contents.id !== request.webContentsId) {
      // The renderer replaced this tab's <webview> (its guest crashed and was
      // remounted, say): the old page is not coming back, so neither is its record.
      this.destroyRecord(stale);
      this.forget(request.browserId);
    }
    const existing = this.records.get(request.browserId);
    if (existing) {
      existing.state = {
        ...existing.state,
        surfaceId: request.surfaceId,
        paneId: request.paneId,
        workspaceId: request.workspaceId,
        chatId: request.chatId,
      };
      existing.rendererInstanceId = request.rendererInstanceId;
      existing.rendererMounted = true;
      existing.boundsSequence = 0;
      existing.ownerWindow = this.getWindow();
      this.hideRecord(existing);
      this.removeFromParent(existing);
      existing.lastBounds = null;
      existing.registeredAt = Date.now();
      this.leases.acquire(request.browserId, PANEL_HOLDER);
      if (request.surfaceVisible !== false) this.applyPendingBounds(existing);
      this.emit(existing);
      return { ...existing.state };
    }

    this.configureBrowserSession();
    const browserSession = this.browserSession();
    const hosted = request.webContentsId === undefined
      ? this.createNativeView(browserSession, request.backgroundColor)
      : this.adoptWebviewContents(request.webContentsId, browserSession);
    const { view, contents } = hosted;
    contents.userAgent = buildDesktopChromeUserAgent();
    // The app-wide context menu only watches BrowserWindows, not native views.
    const disposeContextMenu = contextMenu({
      window: contents,
      showSelectAll: true,
      showInspectElement: !this.electron.app.isPackaged,
    });
    contents.once('destroyed', disposeContextMenu);
    const origin: BrowserTabOrigin = {
      workspaceId: request.workspaceId,
      chatId: request.chatId,
    };
    contents.setWindowOpenHandler((details) =>
      this.handleWindowOpen(details, browserSession, origin));
    // Popups are real windows, so they need the same rules and the same
    // teardown — an untracked one outlives the app window it came from.
    contents.on('did-create-window', (win) =>
      this.trackPopupWindow(win, browserSession, origin));

    const record: BrowserViewRecord = {
      state: {
        browserId: request.browserId,
        surfaceId: request.surfaceId,
        paneId: request.paneId,
        workspaceId: request.workspaceId,
        chatId: request.chatId,
        url: request.url || DEFAULT_URL,
        loadingState: 'idle',
        canGoBack: false,
        canGoForward: false,
        error: null,
      },
      view,
      contents,
      parentWindow: null,
      lastBounds: null,
      lastVisibleBounds: null,
      appliedVisible: false,
      lastAppliedBoundsKey: null,
      rendererInstanceId: request.rendererInstanceId,
      rendererMounted: true,
      boundsSequence: 0,
      ownerWindow: this.getWindow(),
      registeredAt: Date.now(),
      lastDialog: null,
      console: new RingBuffer<ChatBrowserConsoleEntry>(CONSOLE_BUFFER_LIMIT),
      network: new RingBuffer<ChatBrowserNetworkEntry>(NETWORK_BUFFER_LIMIT),
      networkInFlight: new Map(),
    };
    this.records.set(request.browserId, record);
    // The panel that asked for this view holds it until the panel is removed.
    this.leases.acquire(request.browserId, PANEL_HOLDER);
    this.installNavigationListeners(record);
    this.installDialogHandling(record);
    this.installDiagnosticsCapture(record);
    if (!view) {
      // Guests share their window's one focus, so a tab the user is not looking
      // at is never focused, and DOM.focus on its fields would not take. A
      // native view has page focus of its own; emulating it gives a guest the
      // same for the DOM. (Input.* events still need real focus: see typeText.)
      void this.cdp.sendCommand(contents, 'Emulation.setFocusEmulationEnabled', { enabled: true })
        .catch((error: unknown) => log.warn('[chat-browser] focus emulation failed', {
          browserId: request.browserId,
          error: error instanceof Error ? error.message : String(error),
        }));
    }
    this.applyPageTheme(record);
    this.attach(record);
    this.applyPendingBounds(record);
    log.info('[chat-browser] registered native view', {
      browserId: request.browserId,
      paneId: request.paneId,
      chatId: request.chatId,
      url: request.url || DEFAULT_URL,
      storagePath: browserSession.getStoragePath(),
      rendererInstanceId: request.rendererInstanceId,
    });
    void this.navigate({ browserId: request.browserId, url: request.url || DEFAULT_URL });
    this.emit(record);
    return { ...record.state };
  }

  /** A main-process-owned page: the default host. */
  private createNativeView(
    browserSession: Session,
    backgroundColor: string | undefined,
  ): { view: WebContentsView; contents: WebContents } {
    const { WebContentsView } = this.electron;
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        // A page's alert/confirm/prompt would otherwise open a native modal over
        // the whole app window and block until a human clicked it — freezing the
        // renderer, the agent's tool call, and everything else. Dialogs are
        // handled by the injected shims in `installDialogHandling` instead; this
        // is the floor that catches anything they miss.
        disableDialogs: true,
      },
    });
    view.setVisible(false);
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    // Painted in the gap before the page's first paint. Without it the view
    // defaults to white, which flashes against a dark app on every new tab.
    if (backgroundColor) view.setBackgroundColor(backgroundColor);
    return { view, contents: view.webContents };
  }

  /**
   * A page hosted by a `<webview>` in the app window's renderer.
   *
   * The renderer names the guest by id, so check it really is one of ours: a
   * guest of the app window, in the browser partition. Anything else (another
   * window's contents, the chat-mode webview, the app itself) is refused, or a
   * renderer could point the agent's tools at a page they were never meant for.
   * Its web preferences were already pinned in `will-attach-webview`.
   */
  private adoptWebviewContents(
    webContentsId: number,
    browserSession: Session,
  ): { view: null; contents: WebContents } {
    const contents = this.electron.webContents.fromId(webContentsId);
    const win = this.getWindow();
    if (
      !contents
      || contents.isDestroyed()
      || contents.getType() !== 'webview'
      || !win
      || contents.hostWebContents !== win.webContents
      || contents.session !== browserSession
    ) {
      throw new Error('Browser webview is not a guest of the app window.');
    }
    return { view: null, contents };
  }

  get(browserId: string): ChatBrowserSurface | null {
    const record = this.records.get(browserId);
    return record ? { ...record.state } : null;
  }

  listByChat(chatId: string): ChatBrowserSurface[] {
    return Array.from(this.records.values())
      .filter((record) => record.state.chatId === chatId)
      .map((record) => ({ ...record.state }));
  }

  listAll(): ChatBrowserSurface[] {
    return Array.from(this.records.values())
      .map((record) => ({ ...record.state }));
  }

  async navigate(request: ChatBrowserNavigateRequest): Promise<ChatBrowserSurface | null> {
    const record = this.records.get(request.browserId);
    if (!record) return null;
    // Normalize host/port input without changing native callers' absolute URLs
    // such as about:blank. Search text is resolved by the omnibox before IPC.
    const url = looksLikeUrl(request.url) ? normalizeUrl(request.url) : request.url || DEFAULT_URL;
    log.info('[chat-browser] navigate', {
      browserId: request.browserId,
      url,
    });
    try {
      record.state = {
        ...record.state,
        url,
        loadingState: 'loading',
        error: null,
      };
      this.emit(record);
      await record.contents.loadURL(url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.records.has(request.browserId) || record.contents.isDestroyed()) {
        return null;
      }
      if (!isNavigationAbort(null, message)) {
        log.warn('[chat-browser] navigation failed', {
          browserId: request.browserId,
          url,
          error: message,
        });
        this.markFailed(record, message);
      }
    }
    return { ...record.state };
  }

  goBack(browserId: string): ChatBrowserSurface | null {
    const record = this.records.get(browserId);
    if (!record) return null;
    if (record.contents.navigationHistory.canGoBack()) {
      record.contents.navigationHistory.goBack();
    }
    this.updateNavigationFlags(record);
    return { ...record.state };
  }

  goForward(browserId: string): ChatBrowserSurface | null {
    const record = this.records.get(browserId);
    if (!record) return null;
    if (record.contents.navigationHistory.canGoForward()) {
      record.contents.navigationHistory.goForward();
    }
    this.updateNavigationFlags(record);
    return { ...record.state };
  }

  reload(browserId: string): ChatBrowserSurface | null {
    const record = this.records.get(browserId);
    if (!record) return null;
    record.contents.reload();
    return { ...record.state };
  }

  focus(request: Pick<ChatBrowserBoundsRequest, 'browserId' | 'rendererInstanceId'>): boolean {
    const record = this.records.get(request.browserId);
    if (!record || !record.rendererMounted || record.rendererInstanceId !== request.rendererInstanceId
      || (record.view && !record.appliedVisible) || record.contents.isDestroyed()) return false;
    record.contents.focus();
    return true;
  }

  stop(browserId: string): ChatBrowserSurface | null {
    const record = this.records.get(browserId);
    if (!record) return null;
    record.contents.stop();
    this.updateState(record, {
      loadingState: 'idle',
    });
    return { ...record.state };
  }

  setZoom(request: ChatBrowserZoomRequest): ChatBrowserSurface | null {
    const record = this.records.get(request.browserId);
    if (!record) return null;
    this.applyZoom(record, request.zoomFactor);
    this.updateState(record, { zoomFactor: record.state.zoomFactor });
    return { ...record.state };
  }

  find(request: ChatBrowserFindRequest): ChatBrowserSurface | null {
    const record = this.records.get(request.browserId);
    if (!record) return null;
    const text = request.text.trim();
    if (!text) return this.stopFind({ browserId: request.browserId });
    // Match counts arrive asynchronously on `found-in-page`.
    record.contents.findInPage(text, {
      forward: request.forward ?? true,
      findNext: request.recompute ?? true,
    });
    return { ...record.state };
  }

  stopFind(request: ChatBrowserStopFindRequest): ChatBrowserSurface | null {
    const record = this.records.get(request.browserId);
    if (!record) return null;
    record.contents.stopFindInPage('clearSelection');
    this.updateState(record, { findMatches: null });
    return { ...record.state };
  }

  private applyZoom(record: BrowserViewRecord, zoomFactor: number): void {
    const clamped = Math.min(
      BROWSER_ZOOM_STEPS[BROWSER_ZOOM_STEPS.length - 1],
      Math.max(BROWSER_ZOOM_STEPS[0], zoomFactor),
    );
    try {
      record.contents.setZoomFactor(clamped);
    } catch {
      // WebContents can be mid-teardown; state still tracks the intent.
    }
    record.state = { ...record.state, zoomFactor: clamped };
  }

  private trackPopupWindow(
    win: BrowserWindow,
    browserSession: Session,
    origin: BrowserTabOrigin | null,
  ): void {
    this.popupWindows.add(win);
    win.once('closed', () => this.popupWindows.delete(win));
    // A popup can open its own popups; govern them by the same rules, and keep
    // the originating chat so a link inside a popup still lands in that chat's
    // side panel rather than stacking up another window.
    win.webContents.setWindowOpenHandler((details) =>
      this.handleWindowOpen(details, browserSession, origin));
  }

  private closePopupWindows(): void {
    for (const win of this.popupWindows) {
      try {
        if (!win.isDestroyed()) win.close();
      } catch {
        // Already tearing down.
      }
    }
    this.popupWindows.clear();
  }

  /**
   * Decide what a `window.open` / `target=_blank` from an embedded page may do.
   *
   * Tabs and popups open as a child window sharing the browser session, so
   * popup-based flows (OAuth sign-in posting back to `window.opener`) keep
   * working against the same cookie jar. Anything that is not http(s) is handed
   * to the OS instead: `mailto:`, `slack:` and friends belong in their own app,
   * and giving an arbitrary scheme a BrowserWindow is a needless attack surface.
   */
  private handleWindowOpen(
    details: { url: string; disposition: string },
    browserSession: Session,
    origin: BrowserTabOrigin | null,
  ): { action: 'deny' } | { action: 'allow'; overrideBrowserWindowOptions: object } {
    const decision = decideWindowOpen(details);

    if (decision.kind === 'external') {
      log.info('[chat-browser] popup handed to the OS', { url: details.url });
      this.openExternally(details.url);
      return { action: 'deny' };
    }

    if (decision.kind === 'tab') {
      // A link that asks for a tab gets a tab. Without somewhere to put it,
      // denying the window would swallow the click, which is worse than the
      // wrong container — so that case goes to the OS browser.
      if (!origin || !this.onTabRequested) {
        log.info('[chat-browser] tab request has no panel to open in; handing to the OS', {
          url: details.url,
          hasOrigin: origin !== null,
        });
        this.openExternally(details.url);
        return { action: 'deny' };
      }
      const chatId = origin.chatId;
      const opening = this.onTabRequested({
        workspaceId: origin.workspaceId,
        chatId,
        url: details.url,
        background: decision.background,
      });
      void Promise.resolve(opening).catch((error: unknown) => {
        log.warn('[chat-browser] could not open a page-requested tab; handing to the OS', {
          url: details.url,
          chatId,
          error: error instanceof Error ? error.message : String(error),
        });
        // The window is already denied and the click is spent, so the fallback
        // has to be something rather than nothing.
        this.openExternally(details.url);
      });
      return { action: 'deny' };
    }

    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        autoHideMenuBar: true,
        webPreferences: {
          session: browserSession,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
        },
      },
    };
  }

  private openExternally(url: string): void {
    void this.electron.shell.openExternal(url).catch((error: unknown) => {
      log.warn('[chat-browser] failed to open url externally', {
        url,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async captureScreenshot(browserId: string): Promise<ChatBrowserCaptureScreenshotResult> {
    const record = this.records.get(browserId);
    if (!record || record.contents.isDestroyed()) return null;
    try {
      const image = await record.contents.capturePage(undefined, { stayHidden: true });
      // `capturePage` returns physical pixels (2x on a Retina display), but
      // `browser_click` dispatches CDP mouse events in CSS pixels. Downscale to
      // the logical size so coordinates the agent derives from the screenshot
      // land where it expects.
      return { dataUrl: this.toLogicalPixelImage(image).toDataURL() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The renderer asks for a placeholder image whenever the panel hides; a
      // view that is already off screen has nothing to capture. Expected, so
      // keep it out of the default log.
      const write = OFF_SCREEN_CAPTURE_ERROR.test(message) ? log.debug : log.warn;
      write('[chat-browser] failed to capture native view screenshot', { browserId, error: message });
      return null;
    }
  }

  async snapshotAccessibility(
    browserId: string,
    maxNodes = 200,
    filterRole?: string,
  ): Promise<ChatBrowserSnapshotResult> {
    const record = this.records.get(browserId);
    if (!record || record.contents.isDestroyed()) return null;
    const wc = record.contents;
    await this.cdp.sendCommand(wc, 'Accessibility.enable');
    let result: unknown;
    try {
      result = await this.cdp.sendCommand(wc, 'Accessibility.getFullAXTree');
    } finally {
      // Leaving the domain enabled makes Chromium maintain the full AX tree for
      // the page's whole lifetime; disable it once the one-shot snapshot is done.
      await this.cdp.sendCommand(wc, 'Accessibility.disable').catch(() => {});
    }
    return {
      browserId,
      url: record.state.url,
      title: record.state.title,
      nodes: simplifyAccessibilityNodes(result, maxNodes, filterRole),
    };
  }

  /**
   * Elements whose visible text matches, innermost-first.
   *
   * "Innermost" is what makes this useful: the text of a button is also the text
   * of every ancestor up to `<body>`, so without discarding matches that a child
   * also satisfies, the most common result would be the whole document.
   */
  async findElements(request: ChatBrowserFindElementsRequest): Promise<ChatBrowserElementsResult> {
    const needle = request.text.trim();
    if (!needle) return null;
    const limit = clampElementLimit(request.limit);
    // Candidate matching uses textContent, which does not force layout; only the
    // handful that match then pay for a visibility check. Doing it the other way
    // round would lay out the entire document.
    const expression = `(() => {
      const needle = ${JSON.stringify(needle.toLowerCase())};
      const exact = ${request.exact === true};
      const matches = (value) => {
        const text = (value || '').trim().toLowerCase();
        return exact ? text === needle : text.includes(needle);
      };
      const out = [];
      for (const el of document.querySelectorAll('*')) {
        if (!matches(el.textContent)) continue;
        let inner = false;
        for (const child of el.children) {
          if (matches(child.textContent)) { inner = true; break; }
        }
        if (inner) continue;
        if (!el.getClientRects().length) continue;
        out.push(el);
        if (out.length > ${limit}) break;
      }
      return out;
    })()`;
    return this.collectElements(request.browserId, expression, limit);
  }

  /** Elements matching a CSS selector. */
  async queryElements(request: ChatBrowserQueryRequest): Promise<ChatBrowserElementsResult> {
    const selector = request.selector.trim();
    if (!selector) return null;
    const limit = clampElementLimit(request.limit);
    const expression = `(() => {
      // An invalid selector throws inside the page; surface it as no matches
      // rather than a CDP-level error the caller cannot act on.
      let found;
      try { found = document.querySelectorAll(${JSON.stringify(selector)}); }
      catch { return []; }
      return Array.from(found).slice(0, ${limit + 1});
    })()`;
    return this.collectElements(request.browserId, expression, limit);
  }

  /**
   * Run an expression that yields an array of elements, and describe each one.
   *
   * The expression is ours, never the caller's — `find` and `query` differ only
   * in how they select, so this holds the part that must not vary: resolving each
   * element to a `ref` and reading a fixed set of fields off it.
   *
   * One element over `limit` is requested so `truncated` can be honest without a
   * second pass.
   */
  private async collectElements(
    browserId: string,
    expression: string,
    limit: number,
  ): Promise<ChatBrowserElementsResult> {
    const record = this.records.get(browserId);
    if (!record || record.contents.isDestroyed()) return null;
    const wc = record.contents;
    await this.cdp.sendCommand(wc, 'DOM.enable').catch(() => {});
    let arrayObjectId: string | null = null;
    try {
      const evaluated = await this.cdp.sendCommand(wc, 'Runtime.evaluate', { expression });
      arrayObjectId = remoteObjectId(evaluated);
      if (!arrayObjectId) return { browserId, url: record.state.url, matches: [], truncated: false };
      const properties = await this.cdp.sendCommand(wc, 'Runtime.getProperties', {
        objectId: arrayObjectId,
        ownProperties: true,
      });
      const elementIds = arrayElementObjectIds(properties);
      const matches: ChatBrowserElement[] = [];
      for (const objectId of elementIds.slice(0, limit)) {
        const element = await this.describeElement(wc, objectId);
        if (element) matches.push(element);
      }
      return {
        browserId,
        url: record.state.url,
        matches,
        truncated: elementIds.length > limit,
      };
    } catch {
      return null;
    } finally {
      if (arrayObjectId) {
        await this.cdp.sendCommand(wc, 'Runtime.releaseObject', { objectId: arrayObjectId })
          .catch(() => {});
      }
      await this.cdp.sendCommand(wc, 'DOM.disable').catch(() => {});
    }
  }

  private async describeElement(
    wc: DebuggableWebContents,
    objectId: string,
  ): Promise<ChatBrowserElement | null> {
    try {
      // `ref` must be the same currency the snapshot deals in, so click / type /
      // scroll accept what this returns without translation.
      const described = await this.cdp.sendCommand(wc, 'DOM.describeNode', { objectId });
      const backendNodeId = describedBackendNodeId(described);
      const read = await this.cdp.sendCommand(wc, 'Runtime.callFunctionOn', {
        objectId,
        returnByValue: true,
        functionDeclaration: ELEMENT_FIELDS_FN,
      });
      const value = runtimeValue(read);
      const fields = isRecord(value) ? value : {};
      const attributes = isRecord(fields.attributes)
        ? Object.fromEntries(
          Object.entries(fields.attributes)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        )
        : undefined;
      return {
        ...(backendNodeId !== null ? { ref: String(backendNodeId) } : {}),
        ...(typeof fields.tag === 'string' && fields.tag ? { tag: fields.tag } : {}),
        ...(typeof fields.role === 'string' && fields.role ? { role: fields.role } : {}),
        ...(typeof fields.text === 'string' && fields.text ? { text: fields.text } : {}),
        ...(attributes && Object.keys(attributes).length > 0 ? { attributes } : {}),
      };
    } catch {
      return null;
    } finally {
      await this.cdp.sendCommand(wc, 'Runtime.releaseObject', { objectId }).catch(() => {});
    }
  }

  /**
   * Choose options in a `<select>`.
   *
   * A synthetic click cannot drive a native select popup, so the value is set
   * directly — and the `input`/`change` events frameworks listen for are
   * dispatched, which setting `.value` alone does not do.
   */
  async selectOption(request: ChatBrowserSelectOptionRequest): Promise<boolean> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return false;
    const wc = record.contents;
    await this.cdp.sendCommand(wc, 'DOM.enable').catch(() => {});
    try {
      const objectId = await this.resolveRefToObjectId(wc, request.ref);
      if (!objectId) return false;
      try {
        const result = await this.cdp.sendCommand(wc, 'Runtime.callFunctionOn', {
          objectId,
          returnByValue: true,
          functionDeclaration: SELECT_OPTION_FN,
          arguments: [{ value: request.values }],
        });
        return runtimeValue(result) === true;
      } finally {
        await this.cdp.sendCommand(wc, 'Runtime.releaseObject', { objectId }).catch(() => {});
      }
    } catch {
      return false;
    } finally {
      await this.cdp.sendCommand(wc, 'DOM.disable').catch(() => {});
    }
  }

  /**
   * Set several fields in one call.
   *
   * Per-field rather than all-or-nothing: a form where one ref went stale should
   * still get the rest filled, and the caller told which failed, instead of the
   * whole call collapsing into a single unhelpful error.
   */
  async fillForm(request: ChatBrowserFillFormRequest): Promise<ChatBrowserFillFormResult> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return null;
    const wc = record.contents;
    await this.cdp.sendCommand(wc, 'DOM.enable').catch(() => {});
    let filled = 0;
    const failed: string[] = [];
    try {
      for (const field of request.fields) {
        const objectId = await this.resolveRefToObjectId(wc, field.ref);
        if (!objectId) {
          failed.push(field.ref);
          continue;
        }
        try {
          const result = await this.cdp.sendCommand(wc, 'Runtime.callFunctionOn', {
            objectId,
            returnByValue: true,
            functionDeclaration: FILL_FIELD_FN,
            arguments: [{ value: field.value }],
          });
          if (runtimeValue(result) === true) filled += 1;
          else failed.push(field.ref);
        } catch {
          failed.push(field.ref);
        } finally {
          await this.cdp.sendCommand(wc, 'Runtime.releaseObject', { objectId }).catch(() => {});
        }
      }
      return { browserId: request.browserId, filled, failed };
    } finally {
      await this.cdp.sendCommand(wc, 'DOM.disable').catch(() => {});
    }
  }

  /**
   * Resize the page's viewport.
   *
   * The native view's own size belongs to the dock panel showing it, so this
   * overrides the *page's* metrics instead — the agent can test a narrow layout
   * without the panel resizing under the user.
   */
  async resizeViewport(request: ChatBrowserResizeRequest): Promise<boolean> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return false;
    const width = Math.max(1, Math.round(request.width));
    const height = Math.max(1, Math.round(request.height));
    try {
      await this.cdp.sendCommand(record.contents, 'Emulation.setDeviceMetricsOverride', {
        width,
        height,
        // Zero keeps the display's own ratio rather than forcing 1x, so a
        // screenshot after resizing still matches what the user would see.
        deviceScaleFactor: 0,
        mobile: false,
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Undo a `resizeViewport`, handing the page back to the panel's real size. */
  async clearViewportOverride(browserId: string): Promise<boolean> {
    const record = this.records.get(browserId);
    if (!record || record.contents.isDestroyed()) return false;
    try {
      await this.cdp.sendCommand(
        record.contents,
        'Emulation.clearDeviceMetricsOverride',
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A snapshot `ref` as a JS handle, so a function can be called on it.
   *
   * Clicking only needs coordinates, but setting a value needs the element
   * itself; `DOM.resolveNode` is the bridge between the two currencies.
   */
  private async resolveRefToObjectId(
    wc: DebuggableWebContents,
    ref: string,
  ): Promise<string | null> {
    const backendNodeId = parseRef(ref);
    if (backendNodeId === null) return null;
    try {
      const resolved = await this.cdp.sendCommand(wc, 'DOM.resolveNode', { backendNodeId });
      if (!isRecord(resolved)) return null;
      const object = resolved.object;
      return isRecord(object) && typeof object.objectId === 'string' ? object.objectId : null;
    } catch {
      return null;
    }
  }

  /**
   * Capture what a developer would open devtools for: console output, uncaught
   * errors, and network metadata.
   *
   * Subscribed for the life of the tab rather than on demand, because the value
   * is in what already happened — a tool call that enabled capture first would
   * miss the error it was called to explain. Both buffers are bounded and reset
   * on navigation, so they describe the page currently loaded.
   */
  private installDiagnosticsCapture(record: BrowserViewRecord): void {
    const wc = record.contents;
    void (async () => {
      try {
        await this.cdp.sendCommand(wc, 'Runtime.enable');
        await this.cdp.sendCommand(wc, 'Network.enable');
      } catch (error) {
        log.warn('[chat-browser] diagnostics capture unavailable', {
          browserId: record.state.browserId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      this.cdp.onEvent(wc, 'Runtime.consoleAPICalled', (params) => {
        const entry = consoleEntryFromApiCall(params, Date.now());
        if (entry) record.console.push(entry);
      });

      this.cdp.onEvent(wc, 'Runtime.exceptionThrown', (params) => {
        const entry = consoleEntryFromException(params, Date.now());
        if (entry) record.console.push(entry);
      });

      this.cdp.onEvent(wc, 'Network.requestWillBeSent', (params) => {
        if (!isRecord(params) || typeof params.requestId !== 'string') return;
        const request = isRecord(params.request) ? params.request : {};
        const entry: ChatBrowserNetworkEntry = {
          method: typeof request.method === 'string' ? request.method : 'GET',
          url: typeof request.url === 'string' ? request.url : '',
          ...(typeof params.type === 'string' ? { resourceType: params.type } : {}),
          at: Date.now(),
        };
        record.networkInFlight.set(params.requestId, { entry, startedAt: Date.now() });
        record.network.push(entry);
      });

      this.cdp.onEvent(wc, 'Network.responseReceived', (params) => {
        if (!isRecord(params) || typeof params.requestId !== 'string') return;
        const pending = record.networkInFlight.get(params.requestId);
        if (!pending) return;
        const response = isRecord(params.response) ? params.response : {};
        // Mutating the buffered entry in place is deliberate: the request was
        // recorded when it started so ordering reflects when it was made, and
        // the response fills in later.
        if (typeof response.status === 'number') pending.entry.status = response.status;
        if (typeof response.statusText === 'string' && response.statusText) {
          pending.entry.statusText = response.statusText;
        }
        if (typeof response.mimeType === 'string') pending.entry.mimeType = response.mimeType;
      });

      this.cdp.onEvent(wc, 'Network.loadingFinished', (params) => {
        if (!isRecord(params) || typeof params.requestId !== 'string') return;
        const pending = record.networkInFlight.get(params.requestId);
        if (!pending) return;
        pending.entry.durationMs = Date.now() - pending.startedAt;
        record.networkInFlight.delete(params.requestId);
      });

      this.cdp.onEvent(wc, 'Network.loadingFailed', (params) => {
        if (!isRecord(params) || typeof params.requestId !== 'string') return;
        const pending = record.networkInFlight.get(params.requestId);
        if (!pending) return;
        pending.entry.failed = true;
        pending.entry.durationMs = Date.now() - pending.startedAt;
        if (typeof params.errorText === 'string') pending.entry.errorText = params.errorText;
        record.networkInFlight.delete(params.requestId);
      });
    })();
  }

  /** Drop diagnostics for the page being left, so they describe what is loaded. */
  private resetDiagnostics(record: BrowserViewRecord): void {
    record.console.clear();
    record.network.clear();
    record.networkInFlight.clear();
  }

  consoleMessages(request: ChatBrowserConsoleRequest): ChatBrowserConsoleResult {
    const record = this.records.get(request.browserId);
    if (!record) return null;
    return {
      browserId: request.browserId,
      url: record.state.url,
      entries: selectConsoleEntries(record.console.read(), request.level, request.limit),
      dropped: record.console.dropped,
    };
  }

  networkRequests(request: ChatBrowserNetworkRequest): ChatBrowserNetworkResult {
    const record = this.records.get(request.browserId);
    if (!record) return null;
    return {
      browserId: request.browserId,
      url: record.state.url,
      requests: selectNetworkEntries(record.network.read(), request.problemsOnly, request.limit),
      dropped: record.network.dropped,
    };
  }

  /**
   * Computed styles and geometry for one element.
   *
   * A screenshot shows that a layout is wrong; this shows why. The style list is
   * curated rather than the full computed set, which runs to hundreds of
   * properties and would bury the handful that layout bugs actually turn on.
   */
  async inspectElement(request: ChatBrowserInspectRequest): Promise<ChatBrowserInspectResult> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return null;
    const wc = record.contents;
    await this.cdp.sendCommand(wc, 'DOM.enable').catch(() => {});
    try {
      const objectId = await this.resolveRefToObjectId(wc, request.ref);
      if (!objectId) return null;
      try {
        const result = await this.cdp.sendCommand(wc, 'Runtime.callFunctionOn', {
          objectId,
          returnByValue: true,
          functionDeclaration: INSPECT_ELEMENT_FN,
        });
        const value = runtimeValue(result);
        if (!isRecord(value)) return null;
        return {
          browserId: request.browserId,
          ref: request.ref,
          ...(typeof value.tag === 'string' ? { tag: value.tag } : {}),
          ...(isRecord(value.box) ? { box: value.box as NonNullable<ChatBrowserInspectResult>['box'] } : {}),
          ...(isRecord(value.styles)
            ? {
              styles: Object.fromEntries(
                Object.entries(value.styles)
                  .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
              ),
            }
            : {}),
          ...(typeof value.overflowing === 'boolean' ? { overflowing: value.overflowing } : {}),
          ...(typeof value.visible === 'boolean' ? { visible: value.visible } : {}),
        };
      } finally {
        await this.cdp.sendCommand(wc, 'Runtime.releaseObject', { objectId }).catch(() => {});
      }
    } catch {
      return null;
    } finally {
      await this.cdp.sendCommand(wc, 'DOM.disable').catch(() => {});
    }
  }

  async click(request: ChatBrowserClickRequest): Promise<boolean> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return false;
    const wc = record.contents;

    // Prefer a ref (from a snapshot): scroll it into view and click its centre,
    // so the agent acts on the element it named rather than guessed pixels. Fall
    // back to raw coordinates for clicks derived from a screenshot.
    let point: { x: number; y: number } | null = null;
    if (request.ref !== undefined) {
      point = await this.resolveRefToPoint(wc, request.ref);
      if (!point) throw new Error(`Element ref not found or not visible: ${request.ref}`);
    } else if (request.x !== undefined && request.y !== undefined) {
      point = { x: Math.max(0, request.x), y: Math.max(0, request.y) };
    }
    if (!point) throw new Error('click requires either a ref or x and y.');

    await this.cdp.sendCommand(wc, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...point,
      button: 'left',
      clickCount: 1,
    });
    await this.cdp.sendCommand(wc, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...point,
      button: 'left',
      clickCount: 1,
    });
    return true;
  }

  async typeText(request: ChatBrowserTypeRequest): Promise<boolean> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return false;
    const wc = record.contents;
    // Focus the named field first so the text lands there rather than wherever
    // focus happened to be.
    if (request.ref !== undefined) {
      const backendNodeId = parseRef(request.ref);
      if (backendNodeId === null) throw new Error(`Invalid element ref: ${request.ref}`);
      await this.cdp.sendCommand(wc, 'DOM.enable').catch(() => {});
      try {
        await this.cdp.sendCommand(wc, 'DOM.focus', { backendNodeId });
      } finally {
        await this.cdp.sendCommand(wc, 'DOM.disable').catch(() => {});
      }
    }
    if (!request.text) return true;
    if (!record.view) {
      // A guest only receives Input.* events while it holds its window's
      // focus, which a background tab never does. Insert through the page's
      // own editing command instead: same trusted beforeinput/input events,
      // no focus needed. (Focus emulation, set at adoption, is what lets the
      // DOM.focus above take.)
      const inserted = runtimeValue(await this.cdp.sendCommand(wc, 'Runtime.evaluate', {
        expression: `document.execCommand('insertText', false, ${JSON.stringify(request.text)})`,
        returnByValue: true,
      }));
      return inserted === true;
    }
    await this.cdp.sendCommand(wc, 'Input.insertText', { text: request.text });
    return true;
  }

  async scroll(request: ChatBrowserScrollRequest): Promise<boolean> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return false;
    const wc = record.contents;

    // A ref scrolls that element into view — the reliable way to reach content
    // inside a nested scroll container, which a page-level wheel would miss.
    if (request.ref !== undefined) {
      const backendNodeId = parseRef(request.ref);
      if (backendNodeId === null) throw new Error(`Invalid element ref: ${request.ref}`);
      await this.cdp.sendCommand(wc, 'DOM.enable').catch(() => {});
      try {
        await this.cdp.sendCommand(wc, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
      } finally {
        await this.cdp.sendCommand(wc, 'DOM.disable').catch(() => {});
      }
      return true;
    }

    // Otherwise a wheel scroll at the viewport centre, so it drives whichever
    // scroll container sits under the middle of the page.
    const center = await this.viewportCenter(wc);
    await this.cdp.sendCommand(wc, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: center.x,
      y: center.y,
      deltaX: request.deltaX ?? 0,
      deltaY: request.deltaY ?? 0,
    });
    return true;
  }

  /**
   * The viewport-relative centre of the DOM element behind a snapshot ref, or
   * null if it has no box (detached / display:none). Scrolls it into view first
   * so the returned point is on-screen and clickable.
   */
  private async resolveRefToPoint(
    wc: DebuggableWebContents,
    ref: string,
  ): Promise<{ x: number; y: number } | null> {
    const backendNodeId = parseRef(ref);
    if (backendNodeId === null) return null;
    await this.cdp.sendCommand(wc, 'DOM.enable').catch(() => {});
    try {
      await this.cdp
        .sendCommand(wc, 'DOM.scrollIntoViewIfNeeded', { backendNodeId })
        .catch(() => {});
      const box = await this.cdp.sendCommand(wc, 'DOM.getBoxModel', { backendNodeId });
      return boxModelCenter(box);
    } catch {
      return null;
    } finally {
      await this.cdp.sendCommand(wc, 'DOM.disable').catch(() => {});
    }
  }

  private async viewportCenter(wc: DebuggableWebContents): Promise<{ x: number; y: number }> {
    try {
      const result = await this.cdp.sendCommand(wc, 'Runtime.evaluate', {
        expression: '({ w: window.innerWidth, h: window.innerHeight })',
        returnByValue: true,
      });
      const value = runtimeValue(result);
      if (isRecord(value) && typeof value.w === 'number' && typeof value.h === 'number') {
        return { x: Math.round(value.w / 2), y: Math.round(value.h / 2) };
      }
    } catch {
      // Fall through to a safe default.
    }
    return { x: 1, y: 1 };
  }

  async pressKey(request: ChatBrowserPressKeyRequest): Promise<boolean> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return false;
    const key = keyDescriptor(request.key);
    if (key.textOnly) {
      if (!record.view) return await this.typeText({ browserId: request.browserId, text: key.key });
      await this.cdp.sendCommand(record.contents, 'Input.insertText', {
        text: key.key,
      });
      return true;
    }
    if (!record.view && key.accelerator) {
      // CDP key events reach a guest only while it holds its window's focus
      // (see typeText). sendInputEvent goes to the guest's own widget, as
      // trusted input, focused or not.
      const keyCode = key.accelerator;
      record.contents.sendInputEvent({ type: 'keyDown', keyCode });
      // Enter's keydown alone does not submit a form; its char event does.
      if (key.key === 'Enter') record.contents.sendInputEvent({ type: 'char', keyCode: '\r' });
      record.contents.sendInputEvent({ type: 'keyUp', keyCode });
      return true;
    }
    await this.cdp.sendCommand(record.contents, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: key.key,
      code: key.code,
      windowsVirtualKeyCode: key.keyCode,
      nativeVirtualKeyCode: key.keyCode,
    });
    await this.cdp.sendCommand(record.contents, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: key.key,
      code: key.code,
      windowsVirtualKeyCode: key.keyCode,
      nativeVirtualKeyCode: key.keyCode,
    });
    return true;
  }

  async waitForText(request: ChatBrowserWaitForRequest): Promise<ChatBrowserWaitForResult | null> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return null;
    throwIfAborted(request.signal);
    const start = Date.now();
    const timeoutMs = Math.max(0, Math.min(60_000, request.timeoutMs ?? 5_000));
    // Use textContent (no layout) rather than innerText (forces a full
    // style+layout pass) since this polls up to 60s / 4× per second.
    const expression = `(() => {
      const needle = ${JSON.stringify(request.text)};
      const text = document.body?.textContent || document.documentElement?.textContent || '';
      return text.includes(needle);
    })()`;
    while (Date.now() - start <= timeoutMs) {
      throwIfAborted(request.signal);
      const result = await this.cdp.sendCommand(record.contents, 'Runtime.evaluate', {
        expression,
        returnByValue: true,
      });
      if (runtimeValue(result) === true) {
        return {
          browserId: request.browserId,
          text: request.text,
          found: true,
          elapsedMs: Date.now() - start,
        };
      }
      await sleep(250, request.signal);
    }
    return {
      browserId: request.browserId,
      text: request.text,
      found: false,
      elapsedMs: Date.now() - start,
    };
  }

  updateBounds(request: ChatBrowserBoundsRequest): boolean {
    if (!request.rendererInstanceId || !Number.isSafeInteger(request.sequence) || request.sequence < 1) return false;
    const record = this.records.get(request.browserId);
    if (!record) {
      // Only stash bounds for a not-yet-registered view when they are
      // renderable. A hidden-bounds report racing a detach must not re-populate
      // (and leak) the map, and unique per-instance ids never re-register, so
      // storing their hidden bounds would grow the map for the app's lifetime.
      if (isRenderableBounds(request.bounds)) {
        const pending = this.pendingBounds.get(request.browserId);
        if (!pending || pending.rendererInstanceId !== request.rendererInstanceId || pending.sequence < request.sequence) {
          this.pendingBounds.set(request.browserId, request);
        }
      } else {
        this.pendingBounds.delete(request.browserId);
      }
      return true;
    }
    // Reports are queued in the renderer and coalesced, so one can land after
    // the panel that produced it is already gone. Applying it would re-attach
    // and re-show a view with no panel behind it, which is precisely the state
    // this class exists to prevent.
    if (!record.rendererMounted || record.rendererInstanceId !== request.rendererInstanceId
      || request.sequence <= record.boundsSequence || !this.leases.isHeldBy(request.browserId, PANEL_HOLDER)) return false;
    record.boundsSequence = request.sequence;
    record.lastBounds = request.bounds;
    if (isRenderableBounds(request.bounds)) {
      record.lastVisibleBounds = request.bounds;
    }
    if (!request.bounds.visible || request.bounds.width < 2 || request.bounds.height < 2) {
      this.applyBounds(record);
      return true;
    }
    this.attach(record);
    this.applyBounds(record);
    return true;
  }

  detach(browserId: string, rendererInstanceId?: string): boolean {
    const record = this.records.get(browserId);
    if (!record) {
      // Worth seeing: a hard detach for an unknown id means the panel's teardown
      // ran against a browserId that never registered (or already went away).
      log.info('[chat-browser] detach for unknown native view', {
        browserId,
        soft: Boolean(rendererInstanceId),
      });
      return false;
    }
    if (rendererInstanceId && record.rendererInstanceId !== rendererInstanceId) {
      log.info('[chat-browser] ignored stale native view detach', {
        browserId,
        rendererInstanceId,
        currentRendererInstanceId: record.rendererInstanceId,
      });
      return false;
    }
    if (rendererInstanceId) {
      // Visibility, not lifetime: the anchor went away (a chat switch unmounts
      // the side panel) but the tab still exists, so the page stays alive.
      this.detachRendererSurface(record, rendererInstanceId, 'renderer-anchor-detached');
      return true;
    }
    // The panel is gone for good: stop presenting it now, and let teardown
    // follow from the lease once nothing else holds it.
    this.releasePanel(record);
    return true;
  }

  /**
   * Destroy every view belonging to a pane that is going away for good.
   *
   * Closing a single tab is covered by the dock's `onDidRemovePanel`, but that
   * event only fires for an *explicit* removal. When a whole pane closes, the
   * mini-dock is disposed instead, and dockview's disposal path calls
   * `panel.dispose()` directly rather than removing panels — so no removal
   * event is emitted and nothing would ever tear these down. Without this they
   * leak: the page keeps running (timers, network, audio) and the agent keeps
   * listing tabs whose UI no longer exists.
   *
   * Returns the number of views destroyed.
   */
  destroyByPane(paneId: string): number {
    const doomed = Array.from(this.records.values())
      .filter((record) => record.state.paneId === paneId);
    for (const record of doomed) {
      this.releasePanel(record);
    }
    if (doomed.length > 0) {
      log.info('[chat-browser] released pane native views', {
        paneId,
        count: doomed.length,
      });
    }
    return doomed.length;
  }

  /**
   * Destroy views this renderer surface used to own under a different id.
   *
   * A view's id is `paneId::panelId`, but the panel that drives it can change
   * pane while staying mounted — a chat reopened in another pane restores a
   * layout whose params still name the old one, so the same React instance
   * registers twice, milliseconds apart, under two ids. The component only
   * remembers the newer one, so every teardown path targets that; the first
   * view is unreachable from then on and paints over the app forever.
   *
   * `rendererInstanceId` is minted per mount, so it identifies the surface
   * across such a re-key: one mount owns exactly one view, and any earlier view
   * bearing it is by definition abandoned.
   */
  /**
   * Destroy views whose pane no longer exists, per a snapshot of the outer dock.
   *
   * Views deliberately outlive their mini-dock unmounting — switching chats
   * must not close a background chat's tabs — so nothing about the pane going
   * away reaches them on its own. This is the backstop for a pane that is gone
   * for good: closed while its close event was missed, or dropped by a renderer
   * reload. Without it those views stay alive and invisible until the app quits.
   */
  reconcilePanes(livePaneIds: ReadonlySet<string>, observedAt: number): number {
    const orphans = Array.from(this.records.values()).filter((record) => (
      !livePaneIds.has(record.state.paneId) && record.registeredAt <= observedAt
    ));
    for (const record of orphans) {
      this.releasePanel(record);
      log.info('[chat-browser] released native view for closed pane', {
        browserId: record.state.browserId,
        paneId: record.state.paneId,
      });
    }
    return orphans.length;
  }

  /**
   * Destroy views in the observed chat whose dock panel is gone. A pane is
   * reused when switching chats, so another chat's snapshot cannot release its
   * retained browser tabs.
   *
   * A native view is not in the DOM: nothing about closing its panel destroys
   * it, so every teardown path has to remember to say so. Miss one — or lose
   * the race with an unmount — and the view keeps painting over the app with
   * no panel behind it and no way for the user to dismiss it. Rather than
   * trusting each path, this reconciles against the truth: the panels the dock
   * actually has. Any view whose surface is no longer there is gone for good,
   * because a browser panel id is minted per tab and never reused.
   *
   * Only views that registered before the snapshot was taken are eligible — a
   * tab opened after it would legitimately be missing from the list.
   */
  reconcilePane(
    paneId: string,
    liveSurfaceIds: ReadonlySet<string>,
    observedAt: number,
    owner: Pick<ChatBrowserSurface, 'workspaceId' | 'chatId'>,
  ): number {
    const orphans = Array.from(this.records.values()).filter((record) => (
      record.state.paneId === paneId
      && record.state.workspaceId === owner.workspaceId
      && record.state.chatId === owner.chatId
      && !liveSurfaceIds.has(record.state.surfaceId)
      && record.registeredAt <= observedAt
    ));
    for (const record of orphans) {
      this.releasePanel(record);
      log.info('[chat-browser] released orphaned native view', {
        browserId: record.state.browserId,
        paneId,
        surfaceId: record.state.surfaceId,
      });
    }
    return orphans.length;
  }

  async importChromeCookies(): Promise<ChromeCookieImportResult> {
    this.configureBrowserSession();
    return importChromeCookiesIntoSession(this.browserSession());
  }

  destroyAll(): void {
    const browserIds = Array.from(this.records.keys());
    for (const record of this.records.values()) {
      this.destroyRecord(record);
    }
    this.closePopupWindows();
    this.records.clear();
    this.pendingBounds.clear();
    for (const browserId of browserIds) this.onRemove(browserId);
  }

  /**
   * Make a page's JS dialogs observable and answerable without blocking.
   *
   * `Page.javascriptDialogOpening` looks like the right hook and is not: Electron
   * shows its own native modal over the app window and never routes the dialog
   * through the protocol, so the window — and any in-flight tool call — hangs
   * until a human clicks it. `disableDialogs` stops that, but on its own it also
   * makes dialogs invisible and uniformly cancelled.
   *
   * So `alert`/`confirm`/`prompt` are replaced in the page's own world before any
   * of its script runs. They answer immediately from a per-tab policy and report
   * what was asked, which keeps the tab responsive while still letting the agent
   * see the question and decide the answer.
   *
   * The trade-off, and it is a real one: a dialog cannot block waiting for the
   * agent, because `confirm` must return synchronously. The policy is therefore
   * set *before* the action that raises the dialog, not after.
   */
  private installDialogHandling(record: BrowserViewRecord): void {
    const wc = record.contents;
    // beforeunload is the one dialog with no legitimate agent decision behind
    // it: a page must not be able to refuse to close.
    wc.on('will-prevent-unload', (event) => event.preventDefault());
    void (async () => {
      try {
        await this.cdp.sendCommand(wc, 'Page.enable');
        await this.cdp.sendCommand(wc, 'Runtime.addBinding', { name: DIALOG_BINDING });
        this.cdp.onEvent(wc, 'Runtime.bindingCalled', (params) => {
          if (!isRecord(params) || params.name !== DIALOG_BINDING) return;
          this.recordDialog(record, params.payload);
        });
        // For documents loaded from here on...
        await this.cdp.sendCommand(wc, 'Page.addScriptToEvaluateOnNewDocument', {
          source: DIALOG_SHIM_SOURCE,
        });
        // ...and for whatever is already loaded, since registration can land
        // after the first navigation has begun.
        await this.cdp.sendCommand(wc, 'Runtime.evaluate', {
          expression: DIALOG_SHIM_SOURCE,
        });
      } catch (error) {
        log.warn('[chat-browser] dialog shim install failed', {
          browserId: record.state.browserId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  }

  private recordDialog(record: BrowserViewRecord, payload: unknown): void {
    if (typeof payload !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    const dialog = {
      type: typeof parsed.type === 'string' ? parsed.type : 'alert',
      message: typeof parsed.message === 'string' ? parsed.message : '',
      answered: parsed.answered === true,
    };
    log.info('[chat-browser] page dialog', {
      browserId: record.state.browserId,
      type: dialog.type,
      answered: dialog.answered,
    });
    record.lastDialog = dialog;
    this.updateState(record, { lastDialog: dialog });
  }

  /**
   * Set how this tab answers dialogs from now on, and report the last one seen.
   *
   * Named for the Playwright tool it stands in for, but it sets a policy rather
   * than answering an outstanding dialog — see `installDialogHandling` for why
   * blocking is not available here.
   */
  async handleDialog(request: ChatBrowserHandleDialogRequest): Promise<ChatBrowserHandleDialogResult> {
    const record = this.records.get(request.browserId);
    if (!record || record.contents.isDestroyed()) return null;
    const applied = await this.applyDialogPolicy(record, request);
    return {
      browserId: request.browserId,
      applied,
      accept: request.accept,
      ...(record.lastDialog ? { lastDialog: record.lastDialog } : {}),
    };
  }

  private async applyDialogPolicy(
    record: BrowserViewRecord,
    request: ChatBrowserHandleDialogRequest,
  ): Promise<boolean> {
    const policy = JSON.stringify({
      accept: request.accept === true,
      promptText: request.promptText ?? null,
    });
    try {
      const result = await this.cdp.sendCommand(record.contents, 'Runtime.evaluate', {
        expression: `(() => {
          const state = window[${JSON.stringify(DIALOG_STATE_KEY)}];
          if (!state) return false;
          Object.assign(state, ${policy});
          return true;
        })()`,
        returnByValue: true,
      });
      return runtimeValue(result) === true;
    } catch {
      return false;
    }
  }

  private installNavigationListeners(record: BrowserViewRecord): void {
    const wc = record.contents;
    wc.on('did-start-loading', () => {
      this.updateState(record, { loadingState: 'loading', error: null });
    });
    wc.on('did-stop-loading', () => {
      this.updateNavigationFlags(record, {
        loadingState: record.state.loadingState === 'failed' ? 'failed' : 'idle',
      });
    });
    wc.on('did-navigate', (_event, url) => {
      this.library?.recordVisit(url);
      // Diagnostics describe the page currently loaded, not its predecessor.
      this.resetDiagnostics(record);
      // Chromium resets zoom to the origin's default on every new document, so
      // the tab's zoom has to be re-asserted or it silently snaps back to 100%.
      this.applyZoom(record, record.state.zoomFactor ?? DEFAULT_BROWSER_ZOOM);
      this.updateState(record, { url, favicon: undefined, error: null, findMatches: null });
    });
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      this.library?.recordVisit(url, record.state.title);
      this.updateState(record, { url, error: null });
    });
    wc.on('page-title-updated', (_event, title) => {
      this.library?.updatePage(wc.getURL(), { title });
      this.updateState(record, { title });
    });
    wc.on('page-favicon-updated', (_event, favicons) => {
      this.library?.updatePage(wc.getURL(), { favicon: favicons[0] });
      this.updateState(record, { favicon: favicons[0] });
    });
    wc.on('did-fail-load', (_event, code, description, validatedURL, isMainFrame, frameProcessId, frameRoutingId) => {
      if (isMainFrame === false) return;
      if (isNavigationAbort(code, description)) return;
      log.warn('[chat-browser] did-fail-load', {
        browserId: record.state.browserId,
        code,
        description,
        url: validatedURL,
        frameProcessId,
        frameRoutingId,
      });
      this.updateState(record, {
        url: validatedURL || record.state.url,
        loadingState: 'failed',
        error: description || 'Failed to load page',
      });
    });
    wc.on('found-in-page', (_event, result) => {
      // findInPage streams partial results as it scans; only the final tally is
      // an accurate count, so ignore the intermediate ones (they make the
      // "3/12" counter flicker and read low).
      if (result.finalUpdate === false) return;
      this.updateState(record, {
        findMatches: {
          activeMatchOrdinal: result.activeMatchOrdinal,
          matches: result.matches,
        },
      });
      // findInPage pulls keyboard focus onto the page, so without this the user
      // could only type one character in the find box before focus jumped away.
      // Hand focus back to the app window (and thus the find input) once the
      // search settles.
      this.getWindow()?.webContents.focus();
    });
    // The page (native view) is outside the DOM, so a Ctrl/Cmd+F pressed while
    // it has focus never reaches the renderer. Intercept it here and ask the
    // owning panel to open its find bar, so the shortcut works everywhere.
    // The chat switcher's Ctrl+Tab and its Ctrl release are relayed as keys.
    const chatSwitcherRelay = createChatSwitcherRelay();
    wc.on('before-input-event', (event, input) => {
      const relay = chatSwitcherRelay(input);
      if (relay.forward) {
        if (relay.block) event.preventDefault();
        this.getWindow()?.webContents.send(IPC.forwardedKey, forwardedKeyFromInput(input));
        return;
      }
      if (isCloseActivePanelShortcut(input)) {
        event.preventDefault();
        this.getWindow()?.webContents.send(IPC.closeActivePanel);
        return;
      }
      const command = browserCommandForInput(input, process.platform);
      if (command === 'find') {
        event.preventDefault();
        record.ownerWindow?.webContents.send(IPC.chatBrowserRequestFind, { browserId: record.state.browserId });
        return;
      }
      if (!command) return;
      event.preventDefault();
      record.ownerWindow?.webContents.send(IPC.chatBrowserCommand, {
        browserId: record.state.browserId,
        command,
      });
    });
    // The page's renderer died (OOM, sad tab). Without this the view just goes
    // blank while still reporting `idle` — no error, and nothing to click to
    // recover. Surface it through the same failed state as a failed load, which
    // the panel already renders with a dismissible banner.
    wc.on('render-process-gone', (_event, details) => {
      log.warn('[chat-browser] render process gone', {
        browserId: record.state.browserId,
        reason: details.reason,
        exitCode: details.exitCode,
      });
      this.updateState(record, {
        loadingState: 'failed',
        error: `The page stopped responding and was closed (${details.reason}). Reload to try again.`,
      });
    });
    wc.on('unresponsive', () => {
      log.warn('[chat-browser] page unresponsive', { browserId: record.state.browserId });
    });
    wc.on('destroyed', () => {
      this.forget(record.state.browserId);
    });
  }

  /**
   * Flag a tab as agent-driven for the span of one MCP tool call.
   *
   * Reference counted: a chat can have several tool calls in flight against the
   * same tab, so the tab only goes idle again once the last one settles —
   * otherwise the first to finish would clear the indicator while the agent is
   * still working.
   */
  beginAgentActivity(browserId: string): void {
    const depth = (this.agentActivity.get(browserId) ?? 0) + 1;
    this.agentActivity.set(browserId, depth);
    // Hold the view for the duration: the user may close the tab while a tool
    // call is in flight, and tearing the page down under CDP is how you get a
    // crash instead of a tidy "tab not found".
    this.leases.acquire(browserId, AGENT_HOLDER);
    if (depth === 1) this.setAgentBusy(browserId, true);
  }

  endAgentActivity(browserId: string): void {
    const depth = (this.agentActivity.get(browserId) ?? 0) - 1;
    if (depth > 0) {
      this.agentActivity.set(browserId, depth);
      return;
    }
    this.agentActivity.delete(browserId);
    this.setAgentBusy(browserId, false);
    this.leases.release(browserId, AGENT_HOLDER);
  }

  private setAgentBusy(browserId: string, agentBusy: boolean): void {
    const record = this.records.get(browserId);
    // The tab can be gone already (closed mid-call); nothing left to flag.
    if (!record || Boolean(record.state.agentBusy) === agentBusy) return;
    this.updateState(record, { agentBusy });
  }

  /** Drop all state for a view and notify listeners it is gone. */
  /**
   * The panel showing this view is gone for good.
   *
   * Hiding is separate from destroying, and both have to happen. Destruction
   * waits for the last holder — an agent tool call may still be mid-flight, and
   * `browser_wait_for` can hold one for a minute — but a view with no panel has
   * nowhere legitimate to paint, so it must stop painting *now*. Skipping this
   * is what leaves a page floating over the app with nothing behind it.
   */
  private releasePanel(record: BrowserViewRecord): void {
    this.hideRecord(record);
    this.removeFromParent(record);
    this.leases.release(record.state.browserId, PANEL_HOLDER);
  }

  /**
   * The last holder let go: tear the view down.
   *
   * Every other path in this class either takes a lease or drops one. This is
   * the single place a view is destroyed, which is what keeps "should this still
   * exist?" from being re-decided in eight different ways.
   */
  private relinquish(browserId: string): void {
    const record = this.records.get(browserId);
    if (!record) return;
    this.destroyRecord(record);
    this.forget(browserId);
    log.info('[chat-browser] destroyed native view', {
      browserId,
      paneId: record.state.paneId,
    });
  }

  private forget(browserId: string): void {
    const existed = this.records.delete(browserId);
    this.pendingBounds.delete(browserId);
    // A tab closed mid-tool-call would otherwise leak its in-flight count.
    this.agentActivity.delete(browserId);
    // The view is gone, so no lease can still be meaningful. Dropping them here
    // covers the paths that destroy directly (a crashed page, a closing window)
    // without letting a queued release fire against a dead record.
    this.leases.forget(browserId);
    if (existed) this.onRemove(browserId);
  }

  private attach(record: BrowserViewRecord): void {
    if (!record.view) return;
    const win = this.getWindow();
    if (!win || win.isDestroyed()) {
      this.hideRecord(record);
      return;
    }
    this.installParentWindowLifecycleHooks(win);
    if (record.parentWindow === win) return;
    try {
      if (record.parentWindow) record.parentWindow.contentView.removeChildView(record.view);
    } catch {
      // Previous window may already be gone.
    }
    win.contentView.addChildView(record.view);
    record.parentWindow = win;
  }

  private installParentWindowLifecycleHooks(win: BrowserWindow): void {
    if (this.windowsWithLifecycleHooks.has(win)) return;
    this.windowsWithLifecycleHooks.add(win);

    win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      this.scheduleWindowDetach(win, 'renderer-navigation');
    });
    win.webContents.on('render-process-gone', () => {
      this.scheduleWindowDetach(win, 'renderer-process-gone');
    });
    win.webContents.on('destroyed', () => {
      this.destroyWindowRecords(win, 'renderer-destroyed');
    });
  }

  private recordsForWindow(win: BrowserWindow): BrowserViewRecord[] {
    return Array.from(this.records.values())
      .filter((record) => record.ownerWindow === win);
  }

  private scheduleWindowDetach(win: BrowserWindow, reason: string): void {
    const records = this.recordsForWindow(win);
    if (records.length === 0) return;
    log.info('[chat-browser] renderer window lifecycle detached native view surfaces', {
      reason,
      count: records.length,
    });
    for (const record of records) {
      this.detachRendererSurface(record, record.rendererInstanceId, reason);
    }
  }

  private destroyWindowRecords(win: BrowserWindow, reason: string): void {
    const records = this.recordsForWindow(win);
    if (records.length === 0) return;
    log.info('[chat-browser] renderer window lifecycle destroyed native views', {
      reason,
      count: records.length,
    });
    for (const record of records) {
      this.destroyRecord(record);
      this.forget(record.state.browserId);
    }
  }

  private applyBounds(record: BrowserViewRecord): void {
    if (!record.view) return;
    const win = this.getWindow();
    const bounds = record.lastBounds;
    if (!record.rendererMounted || !win || win.isDestroyed() || !bounds || !bounds.visible || bounds.width < 2 || bounds.height < 2) {
      this.hideRecord(record, bounds);
      return;
    }
    const zoom = win.webContents.getZoomFactor();
    this.attach(record);
    if (!record.appliedVisible) this.raise(record, win);
    const scaled = scaleBounds(bounds, zoom);
    record.view.setBounds(scaled);
    record.view.setVisible(true);
    this.logVisibility(record, true, bounds, scaled);
  }

  private applyPendingBounds(record: BrowserViewRecord): boolean {
    const request = this.pendingBounds.get(record.state.browserId);
    if (!request) return false;
    this.pendingBounds.delete(record.state.browserId);
    return this.updateBounds(request);
  }

  private updateNavigationFlags(
    record: BrowserViewRecord,
    patch: Partial<ChatBrowserSurface> = {},
  ): void {
    this.updateState(record, {
      ...patch,
      canGoBack: record.contents.navigationHistory.canGoBack(),
      canGoForward: record.contents.navigationHistory.canGoForward(),
    });
  }

  private updateState(record: BrowserViewRecord, patch: Partial<ChatBrowserSurface>): void {
    record.state = {
      ...record.state,
      ...patch,
    };
    this.emit(record);
  }

  private markFailed(record: BrowserViewRecord, error: string): void {
    this.updateState(record, {
      loadingState: 'failed',
      error,
    });
  }

  private emit(record: BrowserViewRecord): void {
    const state = { ...record.state };
    this.onState(state);
    const win = this.getWindow();
    if (!win || win.isDestroyed()) return;
    win.webContents.send(IPC.chatBrowserState, state);
  }

  private raise(record: BrowserViewRecord, win: BrowserWindow): void {
    if (!record.view) return;
    const children = win.contentView.children;
    if (children[children.length - 1] === record.view) return;
    try {
      win.contentView.addChildView(record.view);
      record.parentWindow = win;
    } catch (error) {
      log.warn('[chat-browser] failed to raise native view', {
        browserId: record.state.browserId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private logVisibility(
    record: BrowserViewRecord,
    visible: boolean,
    bounds?: ChatBrowserBounds | null,
    scaled?: Rectangle,
  ): void {
    const boundsKey = scaled
      ? `${scaled.x}:${scaled.y}:${scaled.width}:${scaled.height}`
      : 'none';
    if (record.appliedVisible === visible && record.lastAppliedBoundsKey === boundsKey) return;
    record.appliedVisible = visible;
    record.lastAppliedBoundsKey = boundsKey;
    log.debug('[chat-browser] native view visibility changed', {
      browserId: record.state.browserId,
      visible,
      bounds,
      scaled,
    });
  }

  private destroyRecord(record: BrowserViewRecord): void {
    try {
      this.hideRecord(record);
      this.removeFromParent(record);
    } catch {
      // Native view may already be detached.
    }
    try {
      this.cdp.detach(record.contents);
      record.contents.stop();
      if (!record.contents.isDestroyed()) {
        record.contents.close({ waitForBeforeUnload: false });
      }
    } catch {
      // WebContents may already be destroyed during window teardown.
    }
    record.parentWindow = null;
  }

  private detachRendererSurface(
    record: BrowserViewRecord,
    rendererInstanceId: string,
    reason: string,
  ): void {
    const wasMounted = record.rendererMounted;
    record.rendererMounted = false;
    this.pendingBounds.delete(record.state.browserId);
    this.hideRecord(record);
    this.removeFromParent(record);
    // Anchors re-send detach while they stay unmounted; log the transition once.
    if (!wasMounted) return;
    log.info('[chat-browser] detached renderer native view surface', {
      browserId: record.state.browserId,
      rendererInstanceId,
      reason,
    });
  }

  private hideRecord(record: BrowserViewRecord, bounds: ChatBrowserBounds | null = record.lastBounds): void {
    try {
      if (!record.view) return;
      if (record.contents.isFocused()) record.ownerWindow?.webContents.focus();
      record.view.setVisible(false);
    } catch {
      // View may already be gone during window teardown.
    }
    this.logVisibility(record, false, bounds);
  }

  private removeFromParent(record: BrowserViewRecord): void {
    if (!record.parentWindow || !record.view) return;
    try {
      record.parentWindow.contentView.removeChildView(record.view);
    } catch {
      // The parent window can be destroyed before the scheduled detach runs.
    }
    record.parentWindow = null;
  }

  /**
   * One persistent session backs every browser tab in every chat, so the user's
   * logged-in sessions accumulate in it — and the agent can drive pages that use
   * them, with no consent step in between. That is a knowingly accepted risk,
   * not an oversight: see `docs/architecture/embedded-browser-agent-trust.md`
   * for what is and is not exposed, and for the changes that should reopen the
   * decision. Widening this session, or adding a tool that can execute page
   * script, read storage, or issue requests, is exactly such a change.
   */
  private configureBrowserSession(): void {
    if (this.browserSessionConfigured) return;
    this.browserSessionConfigured = true;
    const browserSession = this.browserSession();
    const isAllowedPermission = (perm: string): boolean =>
      perm === 'fullscreen' || perm === 'clipboard-sanitized-write';
    browserSession.setPermissionRequestHandler((_wc, perm, cb) => cb(isAllowedPermission(perm)));
    browserSession.setPermissionCheckHandler((_wc, perm) => isAllowedPermission(perm));
  }

  private browserSession(): Session {
    return this.electron.session.fromPartition(BROWSER_PARTITION);
  }

  /**
   * Deliberately NOT capped to a maximum size: `browser_click` takes CSS-pixel
   * coordinates that the agent reads off this image, so it has to stay 1:1 with
   * logical pixels. Capping is safe for a snapshot-and-click-by-ref agent, not
   * for a coordinate one. The capture is the viewport (not the full page), so it
   * is already bounded by the panel's size.
   */
  private toLogicalPixelImage(image: NativeImage): NativeImage {
    const scale = this.currentScaleFactor();
    const size = image.getSize();
    if (scale <= 1 || size.width < 2 || size.height < 2) return image;
    return image.resize({
      width: Math.round(size.width / scale),
      height: Math.round(size.height / scale),
    });
  }

  private currentScaleFactor(): number {
    const win = this.getWindow();
    if (!win || win.isDestroyed()) return 1;
    try {
      return this.electron.screen.getDisplayMatching(win.getBounds()).scaleFactor || 1;
    } catch {
      return 1;
    }
  }
}

function loadElectron(): ElectronRuntime {
  const electron = require('electron') as ElectronRuntime | string;
  if (typeof electron === 'string' || !electron.WebContentsView) {
    throw new Error('WebContentsView is only available in Electron main.');
  }
  return electron;
}

function scaleBounds(bounds: ChatBrowserBounds, zoom: number): Rectangle {
  return {
    x: Math.max(0, Math.round(bounds.x * zoom)),
    y: Math.max(0, Math.round(bounds.y * zoom)),
    width: Math.max(0, Math.round(bounds.width * zoom)),
    height: Math.max(0, Math.round(bounds.height * zoom)),
  };
}

function isRenderableBounds(bounds: ChatBrowserBounds | null): bounds is ChatBrowserBounds {
  return Boolean(bounds?.visible && bounds.width >= 2 && bounds.height >= 2);
}

function buildDesktopChromeUserAgent(): string {
  const chromeVersion = process.versions.chrome;
  const platform = process.platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : process.platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

function isNavigationAbort(code: number | null, description: string | undefined): boolean {
  return code === -3 || /\bERR_ABORTED\b/i.test(description ?? '');
}

/** A snapshot ref back to its CDP `backendNodeId`, or null if malformed. */
function parseRef(ref: string): number | null {
  const parsed = Number(ref);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Viewport-relative centre of a `DOM.getBoxModel` result, or null. */
function boxModelCenter(box: unknown): { x: number; y: number } | null {
  const model = isRecord(box) && isRecord(box.model) ? box.model : null;
  const content = model && Array.isArray(model.content) ? model.content : null;
  if (!content || content.length < 8) return null;
  const xs = [content[0], content[2], content[4], content[6]];
  const ys = [content[1], content[3], content[5], content[7]];
  if (![...xs, ...ys].every((n) => typeof n === 'number')) return null;
  return {
    x: Math.round((xs as number[]).reduce((a, b) => a + b, 0) / 4),
    y: Math.round((ys as number[]).reduce((a, b) => a + b, 0) / 4),
  };
}


type KeyDescriptor = {
  key: string;
  code?: string;
  keyCode?: number;
  /** Electron's name for the key, for `sendInputEvent`. */
  accelerator?: string;
  textOnly?: boolean;
};

const KEY_DESCRIPTORS: Record<string, KeyDescriptor> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, accelerator: 'Enter' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9, accelerator: 'Tab' },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27, accelerator: 'Escape' },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8, accelerator: 'Backspace' },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46, accelerator: 'Delete' },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, accelerator: 'Left' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, accelerator: 'Up' },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, accelerator: 'Right' },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, accelerator: 'Down' },
  Home: { key: 'Home', code: 'Home', keyCode: 36, accelerator: 'Home' },
  End: { key: 'End', code: 'End', keyCode: 35, accelerator: 'End' },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33, accelerator: 'PageUp' },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34, accelerator: 'PageDown' },
};

function keyDescriptor(rawKey: string): KeyDescriptor {
  const key = rawKey.trim();
  if (!key) {
    throw new Error('Key is required.');
  }
  if (KEY_DESCRIPTORS[key]) return KEY_DESCRIPTORS[key];
  if (key.length === 1) return { key, textOnly: true };
  throw new Error(`Unsupported key: ${key}`);
}

/** Select options by value, then fire the events frameworks listen for. */
const SELECT_OPTION_FN = `function (values) {
  if (this.tagName !== 'SELECT') return false;
  const wanted = new Set(values.map(String));
  let matched = false;
  for (const option of this.options) {
    const hit = wanted.has(option.value);
    option.selected = this.multiple ? hit : (hit && !matched);
    if (hit) matched = true;
  }
  if (!matched) return false;
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}`;

/** Set one field's value, covering checkboxes, radios, selects and text. */
const FILL_FIELD_FN = `function (value) {
  const tag = this.tagName;
  const type = (this.getAttribute('type') || '').toLowerCase();
  if (tag === 'SELECT') {
    let matched = false;
    for (const option of this.options) {
      option.selected = option.value === value;
      if (option.selected) matched = true;
    }
    if (!matched) return false;
  } else if (type === 'checkbox' || type === 'radio') {
    this.checked = value === 'true' || value === '1' || value === 'on';
  } else if (tag === 'INPUT' || tag === 'TEXTAREA') {
    this.value = value;
  } else if (this.isContentEditable) {
    this.textContent = value;
  } else {
    return false;
  }
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}`;

/** Fields read off a located element, in the page. Allowlisted, never arbitrary. */
const ELEMENT_FIELDS_FN = `function () {
  const allowed = [
    'id', 'name', 'type', 'href', 'src', 'value', 'placeholder',
    'title', 'alt', 'role', 'aria-label', 'data-testid', 'disabled',
  ];
  const attributes = {};
  for (const key of allowed) {
    const value = this.getAttribute && this.getAttribute(key);
    if (typeof value === 'string' && value !== '') attributes[key] = value.slice(0, 200);
  }
  // innerText reflects what is actually rendered; the element already passed a
  // visibility check, so the layout cost is paid on a handful of nodes.
  const text = ((this.innerText || this.textContent) || '').trim().replace(/\\s+/g, ' ');
  return {
    tag: (this.tagName || '').toLowerCase(),
    role: (this.getAttribute && this.getAttribute('role')) || '',
    text: text.slice(0, 200),
    attributes,
  };
}`;

/** Geometry and the computed styles layout bugs actually turn on. */
const INSPECT_ELEMENT_FN = `function () {
  const rect = this.getBoundingClientRect();
  const computed = window.getComputedStyle(this);
  const keep = [
    'display', 'position', 'visibility', 'opacity', 'z-index', 'overflow',
    'width', 'height', 'max-width', 'max-height', 'min-width', 'min-height',
    'margin', 'padding', 'border', 'box-sizing',
    'flex-direction', 'flex-wrap', 'align-items', 'justify-content', 'gap', 'flex',
    'grid-template-columns', 'grid-template-rows',
    'font-size', 'font-family', 'font-weight', 'line-height', 'color',
    'background-color', 'text-align', 'white-space', 'transform',
  ];
  const styles = {};
  for (const key of keep) {
    const value = computed.getPropertyValue(key);
    if (value) styles[key] = value;
  }
  const overflowing =
    this.scrollWidth > this.clientWidth + 1 || this.scrollHeight > this.clientHeight + 1;
  return {
    tag: (this.tagName || '').toLowerCase(),
    box: {
      x: Math.round(rect.x), y: Math.round(rect.y),
      width: Math.round(rect.width), height: Math.round(rect.height),
    },
    styles: styles,
    overflowing: overflowing,
    visible: rect.width > 0 && rect.height > 0
      && computed.display !== 'none' && computed.visibility !== 'hidden',
  };
}`;

/** Cap on elements returned by a single find/query. */
function clampElementLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return 20;
  return Math.max(1, Math.min(50, Math.floor(limit)));
}

/** The `objectId` of a `Runtime.evaluate` result, when it returned by handle. */
function remoteObjectId(result: unknown): string | null {
  if (!isRecord(result)) return null;
  const remote = result.result;
  if (!isRecord(remote)) return null;
  return typeof remote.objectId === 'string' ? remote.objectId : null;
}

/**
 * Element `objectId`s from a `Runtime.getProperties` response, in array order.
 *
 * Array indices come back as string property names, so they are sorted
 * numerically — property order is not guaranteed to be the array's order.
 */
function arrayElementObjectIds(result: unknown): string[] {
  if (!isRecord(result) || !Array.isArray(result.result)) return [];
  const indexed: Array<{ index: number; objectId: string }> = [];
  for (const raw of result.result) {
    if (!isRecord(raw) || typeof raw.name !== 'string') continue;
    const index = Number(raw.name);
    if (!Number.isInteger(index) || index < 0) continue;
    const value = raw.value;
    if (!isRecord(value) || typeof value.objectId !== 'string') continue;
    indexed.push({ index, objectId: value.objectId });
  }
  indexed.sort((a, b) => a.index - b.index);
  return indexed.map((entry) => entry.objectId);
}

/** `backendNodeId` from a `DOM.describeNode` response. */
function describedBackendNodeId(result: unknown): number | null {
  if (!isRecord(result)) return null;
  const node = result.node;
  if (!isRecord(node)) return null;
  return typeof node.backendNodeId === 'number' ? node.backendNodeId : null;
}

function runtimeValue(result: unknown): unknown {
  if (!isRecord(result)) return undefined;
  const remoteObject = result.result;
  return isRecord(remoteObject) ? remoteObject.value : undefined;
}
