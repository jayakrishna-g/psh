import type {
  ChatBrowserBoundsRequest,
  ChatBrowserCaptureScreenshotResult,
  ChatBrowserClickRequest,
  ChatBrowserDetachRequest,
  ChatBrowserElementsResult,
  ChatBrowserFillFormRequest,
  ChatBrowserFillFormResult,
  ChatBrowserFindElementsRequest,
  ChatBrowserHandleDialogRequest,
  ChatBrowserHandleDialogResult,
  ChatBrowserConsoleRequest,
  ChatBrowserConsoleResult,
  ChatBrowserInspectRequest,
  ChatBrowserInspectResult,
  ChatBrowserNetworkRequest,
  ChatBrowserNetworkResult,
  ChatBrowserResizeRequest,
  ChatBrowserSelectOptionRequest,
  ChatBrowserFindRequest,
  ChatBrowserNavigateRequest,
  ChatBrowserOpenRequest,
  ChatBrowserPressKeyRequest,
  ChatBrowserQueryRequest,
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
import { nativeBrowserId } from '../../../shared/browser-surface-types.js';
import type { ChromeCookieImportResult } from '../../../shared/profile-types.js';
import type { SurfaceDisplayService } from '../surface-display/index.js';

export class ChatBrowserService {
  private readonly browsers = new Map<string, ChatBrowserSurface>();
  private readonly browserViews?: ChatBrowserNativeViews;
  private readonly nativeReadyWaiters = new Map<string, Set<(surface: ChatBrowserSurface) => void>>();
  private readonly nativeReadyTimeoutMs: number;

  constructor(
    private readonly surfaceDisplay?: SurfaceDisplayService,
    options: ChatBrowserServiceOptions = {},
  ) {
    this.browserViews = options.nativeViews
      ?? options.createNativeViews?.(
        (state) => this.record(state),
        (browserId) => this.forget(browserId),
        (request) => this.openTabForPage(request),
      );
    this.nativeReadyTimeoutMs = options.nativeReadyTimeoutMs ?? 5_000;
  }

  /**
   * Open a tab a page asked for, e.g. a `target=_blank` link the user clicked.
   *
   * Returns a bare promise rather than handling its own failure: this module is
   * exercised outside Electron, so it cannot import `electron-log`, and the
   * caller in `BrowserViewManager` both logs and has somewhere to fall back to.
   */
  private openTabForPage(request: ChatBrowserOpenRequest): Promise<void> {
    return this.openVisible(request).then(() => undefined);
  }

  async openVisible(request: ChatBrowserOpenRequest): Promise<ChatBrowserSurface> {
    if (!this.surfaceDisplay) {
      throw new Error('Surface display is unavailable.');
    }
    const result = await this.surfaceDisplay.send({
      type: 'openPanel',
      paneId: request.paneId,
      // Lets the renderer open the tab in the pane hosting THIS chat rather than
      // the focused one — an agent turn in a background chat must not hijack the
      // pane the user is looking at.
      workspaceId: request.workspaceId,
      chatId: request.chatId,
      panel: {
        kind: 'browser',
        url: request.url,
        ...(request.background ? { background: true } : {}),
      },
    });
    if (!result.ok) {
      throw new Error(result.error);
    }
    if (!result.panelId) {
      throw new Error('Browser panel opened without a surface id.');
    }

    const surfaceId = result.panelId;
    const browserId = nativeBrowserId(request.chatId, surfaceId);
    const surface: ChatBrowserSurface = {
      browserId,
      surfaceId,
      paneId: result.paneId,
      workspaceId: request.workspaceId,
      chatId: request.chatId,
      url: request.url,
      loadingState: 'idle',
      canGoBack: false,
      canGoForward: false,
      error: null,
    };
    this.record(surface);
    // The panel is already open; if the native view doesn't report ready in
    // time (e.g. mounted in a hidden dock group), fall back to the placeholder
    // surface instead of letting the timeout reject out of the tool call.
    const native = await this.waitForNativeView(browserId).catch(() => null);
    return native ?? surface;
  }

  /**
   * Run an agent-originated action against a tab, flagging the tab as
   * agent-driven for its duration so the UI can show it.
   *
   * The user's own navigation goes straight to the service and is deliberately
   * NOT wrapped — the indicator means "the agent is at the wheel", not "the tab
   * is busy".
   */
  async runAgentAction<T>(browserId: string, action: () => Promise<T>): Promise<T> {
    this.browserViews?.beginAgentActivity(browserId);
    try {
      return await action();
    } finally {
      this.browserViews?.endAgentActivity(browserId);
    }
  }

  get(browserId: string): ChatBrowserSurface | null {
    const native = this.browserViews?.get(browserId);
    if (native) return native;
    return this.browsers.get(browserId) ?? null;
  }

  listByChat(chatId: string): ChatBrowserSurface[] {
    const surfaces = new Map<string, ChatBrowserSurface>();
    for (const browser of this.browsers.values()) {
      if (browser.chatId === chatId) surfaces.set(browser.browserId, browser);
    }
    for (const browser of this.browserViews?.listByChat(chatId) ?? []) {
      surfaces.set(browser.browserId, browser);
    }
    return Array.from(surfaces.values());
  }

  listAll(): ChatBrowserSurface[] {
    const surfaces = new Map<string, ChatBrowserSurface>();
    for (const browser of this.browsers.values()) {
      surfaces.set(browser.browserId, browser);
    }
    for (const browser of this.browserViews?.listAll() ?? []) {
      surfaces.set(browser.browserId, browser);
    }
    return Array.from(surfaces.values());
  }

  async selectVisible(browserId: string): Promise<boolean> {
    const browser = this.browsers.get(browserId);
    if (!browser || !this.surfaceDisplay) return false;
    const result = await this.surfaceDisplay.send({
      type: 'focusPanel',
      paneId: browser.paneId,
      panelId: browser.surfaceId,
    });
    return result.ok;
  }

  async closeVisible(browserId: string): Promise<boolean> {
    const browser = this.browsers.get(browserId);
    if (!browser || !this.surfaceDisplay) return false;
    const result = await this.surfaceDisplay.send({
      type: 'closePanel',
      paneId: browser.paneId,
      panelId: browser.surfaceId,
    });
    if (result.ok) this.browsers.delete(browserId);
    if (result.ok) this.browserViews?.detach(browserId);
    return result.ok;
  }

  registerNativeView(request: ChatBrowserRegisterRequest): ChatBrowserSurface {
    const surface = this.browserViews?.register(request) ?? {
      browserId: request.browserId,
      surfaceId: request.surfaceId,
      paneId: request.paneId,
      workspaceId: request.workspaceId,
      chatId: request.chatId,
      url: request.url,
      loadingState: 'idle' as const,
      canGoBack: false,
      canGoForward: false,
      error: null,
    };
    this.record(surface);
    this.resolveNativeReady(surface);
    return surface;
  }

  updateNativeBounds(request: ChatBrowserBoundsRequest): boolean {
    return this.browserViews?.updateBounds(request) ?? false;
  }

  navigate(request: ChatBrowserNavigateRequest): Promise<ChatBrowserSurface | null> {
    return this.browserViews?.navigate(request) ?? Promise.resolve(null);
  }

  goBack(browserId: string): ChatBrowserSurface | null {
    return this.browserViews?.goBack(browserId) ?? null;
  }

  goForward(browserId: string): ChatBrowserSurface | null {
    return this.browserViews?.goForward(browserId) ?? null;
  }

  reload(browserId: string): ChatBrowserSurface | null {
    return this.browserViews?.reload(browserId) ?? null;
  }

  focus(request: Pick<ChatBrowserBoundsRequest, 'browserId' | 'rendererInstanceId'>): boolean {
    return this.browserViews?.focus?.(request) ?? false;
  }

  stop(browserId: string): ChatBrowserSurface | null {
    return this.browserViews?.stop(browserId) ?? null;
  }

  setZoom(request: ChatBrowserZoomRequest): ChatBrowserSurface | null {
    return this.browserViews?.setZoom(request) ?? null;
  }

  find(request: ChatBrowserFindRequest): ChatBrowserSurface | null {
    return this.browserViews?.find(request) ?? null;
  }

  stopFind(request: ChatBrowserStopFindRequest): ChatBrowserSurface | null {
    return this.browserViews?.stopFind(request) ?? null;
  }

  captureScreenshot(browserId: string): Promise<ChatBrowserCaptureScreenshotResult> {
    return this.browserViews?.captureScreenshot(browserId) ?? Promise.resolve(null);
  }

  handleDialog(request: ChatBrowserHandleDialogRequest): Promise<ChatBrowserHandleDialogResult> {
    return this.browserViews?.handleDialog(request) ?? Promise.resolve(null);
  }

  selectOption(request: ChatBrowserSelectOptionRequest): Promise<boolean> {
    return this.browserViews?.selectOption(request) ?? Promise.resolve(false);
  }

  fillForm(request: ChatBrowserFillFormRequest): Promise<ChatBrowserFillFormResult> {
    return this.browserViews?.fillForm(request) ?? Promise.resolve(null);
  }

  resizeViewport(request: ChatBrowserResizeRequest): Promise<boolean> {
    return this.browserViews?.resizeViewport(request) ?? Promise.resolve(false);
  }

  consoleMessages(request: ChatBrowserConsoleRequest): ChatBrowserConsoleResult {
    return this.browserViews?.consoleMessages(request) ?? null;
  }

  networkRequests(request: ChatBrowserNetworkRequest): ChatBrowserNetworkResult {
    return this.browserViews?.networkRequests(request) ?? null;
  }

  inspectElement(request: ChatBrowserInspectRequest): Promise<ChatBrowserInspectResult> {
    return this.browserViews?.inspectElement(request) ?? Promise.resolve(null);
  }

  findElements(request: ChatBrowserFindElementsRequest): Promise<ChatBrowserElementsResult> {
    return this.browserViews?.findElements(request) ?? Promise.resolve(null);
  }

  queryElements(request: ChatBrowserQueryRequest): Promise<ChatBrowserElementsResult> {
    return this.browserViews?.queryElements(request) ?? Promise.resolve(null);
  }

  snapshotAccessibility(
    browserId: string,
    maxNodes?: number,
    filterRole?: string,
  ): Promise<ChatBrowserSnapshotResult> {
    return this.browserViews?.snapshotAccessibility(browserId, maxNodes, filterRole)
      ?? Promise.resolve(null);
  }

  click(request: ChatBrowserClickRequest): Promise<boolean> {
    return this.browserViews?.click(request) ?? Promise.resolve(false);
  }

  typeText(request: ChatBrowserTypeRequest): Promise<boolean> {
    return this.browserViews?.typeText(request) ?? Promise.resolve(false);
  }

  scroll(request: ChatBrowserScrollRequest): Promise<boolean> {
    return this.browserViews?.scroll(request) ?? Promise.resolve(false);
  }

  pressKey(request: ChatBrowserPressKeyRequest): Promise<boolean> {
    return this.browserViews?.pressKey(request) ?? Promise.resolve(false);
  }

  waitForText(request: ChatBrowserWaitForRequest): Promise<ChatBrowserWaitForResult | null> {
    return this.browserViews?.waitForText(request) ?? Promise.resolve(null);
  }

  importChromeCookies(): Promise<ChromeCookieImportResult> {
    return this.browserViews?.importChromeCookies() ?? Promise.resolve({
      ok: false,
      status: 'error',
      source: 'chrome',
      imported: 0,
      skipped: 0,
      failed: 0,
      error: 'Browser session is unavailable.',
    });
  }

  detachNativeView(request: ChatBrowserDetachRequest): boolean {
    if (!this.browserViews) {
      return request.rendererInstanceId ? false : this.browsers.delete(request.browserId);
    }
    const detached = this.browserViews.detach(request.browserId, request.rendererInstanceId);
    if (!request.rendererInstanceId) {
      // Drop it whether or not a native view answered. A tab whose view never
      // registered (or was already reaped) still has a record here, and gating
      // this on `detached` would strand it — leaving the agent listing and
      // driving a tab the user has closed.
      this.browsers.delete(request.browserId);
    }
    return detached;
  }

  /**
   * Tear down every browser owned by a closing pane, for the user, the agent
   * and the native view alike. See `BrowserViewManager.destroyByPane` for why
   * the dock's per-panel removal event cannot cover this.
   */
  destroyPane(paneId: string): number {
    // Drop agent-opened records first: without a native view (registration
    // failed, or it never attached) nothing would fire `onRemove` for them.
    for (const [browserId, browser] of this.browsers) {
      if (browser.paneId === paneId) this.browsers.delete(browserId);
    }
    return this.browserViews?.destroyByPane(paneId) ?? 0;
  }

  /**
   * Reconcile the observed chat's browsers against its dock panels. The pane
   * can host another chat later; its snapshot does not close earlier chats' tabs.
   */
  reconcilePane(
    paneId: string,
    liveSurfaceIds: ReadonlySet<string>,
    observedAt: number,
    owner: Pick<ChatBrowserSurface, 'workspaceId' | 'chatId'>,
  ): number {
    for (const [browserId, browser] of this.browsers) {
      if (browser.paneId === paneId
        && browser.workspaceId === owner.workspaceId && browser.chatId === owner.chatId
        && !liveSurfaceIds.has(browser.surfaceId)) {
        this.browsers.delete(browserId);
      }
    }
    return this.browserViews?.reconcilePane(paneId, liveSurfaceIds, observedAt, owner) ?? 0;
  }

  /**
   * Reconcile against the panes the outer dock still has, dropping browsers
   * whose pane is gone. See `BrowserViewManager.reconcilePanes`.
   */
  reconcilePanes(livePaneIds: ReadonlySet<string>, observedAt: number): number {
    for (const [browserId, browser] of this.browsers) {
      if (!livePaneIds.has(browser.paneId)) this.browsers.delete(browserId);
    }
    return this.browserViews?.reconcilePanes(livePaneIds, observedAt) ?? 0;
  }

  destroyAll(): void {
    this.browserViews?.destroyAll();
    this.browsers.clear();
  }

  private record(surface: ChatBrowserSurface): void {
    this.browsers.set(surface.browserId, surface);
  }

  /**
   * Drop a surface whose native view was torn down by the view manager itself
   * (page crash, renderer destroyed) so `listByChat`/`get` never return a ghost
   * tab whose browserId then fails every navigate/click.
   */
  private forget(browserId: string): void {
    this.browsers.delete(browserId);
  }

  private waitForNativeView(browserId: string): Promise<ChatBrowserSurface | null> {
    if (!this.browserViews || this.nativeReadyTimeoutMs <= 0) {
      return Promise.resolve(null);
    }
    const existing = this.browserViews.get(browserId);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      let waiters = this.nativeReadyWaiters.get(browserId);
      if (!waiters) {
        waiters = new Set();
        this.nativeReadyWaiters.set(browserId, waiters);
      }
      const timer = setTimeout(() => {
        waiters?.delete(resolveReady);
        if (waiters?.size === 0) {
          this.nativeReadyWaiters.delete(browserId);
        }
        reject(new Error(`Browser native view did not become ready: ${browserId}`));
      }, this.nativeReadyTimeoutMs);
      const resolveReady = (surface: ChatBrowserSurface): void => {
        clearTimeout(timer);
        resolve(surface);
      };
      waiters.add(resolveReady);
    });
  }

  private resolveNativeReady(surface: ChatBrowserSurface): void {
    const waiters = this.nativeReadyWaiters.get(surface.browserId);
    if (!waiters) return;
    this.nativeReadyWaiters.delete(surface.browserId);
    for (const resolve of waiters) {
      resolve(surface);
    }
  }
}

type ChatBrowserServiceOptions = {
  nativeReadyTimeoutMs?: number;
  nativeViews?: ChatBrowserNativeViews;
  createNativeViews?: (
    record: (surface: ChatBrowserSurface) => void,
    forget: (browserId: string) => void,
    openTab: (request: ChatBrowserOpenRequest) => Promise<void>,
  ) => ChatBrowserNativeViews;
};

type ChatBrowserNativeViews = {
  beginAgentActivity(browserId: string): void;
  endAgentActivity(browserId: string): void;
  get(browserId: string): ChatBrowserSurface | null;
  listByChat(chatId: string): ChatBrowserSurface[];
  listAll(): ChatBrowserSurface[];
  register(request: ChatBrowserRegisterRequest): ChatBrowserSurface;
  updateBounds(request: ChatBrowserBoundsRequest): boolean;
  navigate(request: ChatBrowserNavigateRequest): Promise<ChatBrowserSurface | null>;
  goBack(browserId: string): ChatBrowserSurface | null;
  goForward(browserId: string): ChatBrowserSurface | null;
  reload(browserId: string): ChatBrowserSurface | null;
  focus?(request: Pick<ChatBrowserBoundsRequest, 'browserId' | 'rendererInstanceId'>): boolean;
  stop(browserId: string): ChatBrowserSurface | null;
  setZoom(request: ChatBrowserZoomRequest): ChatBrowserSurface | null;
  find(request: ChatBrowserFindRequest): ChatBrowserSurface | null;
  stopFind(request: ChatBrowserStopFindRequest): ChatBrowserSurface | null;
  captureScreenshot(browserId: string): Promise<ChatBrowserCaptureScreenshotResult>;
  handleDialog(request: ChatBrowserHandleDialogRequest): Promise<ChatBrowserHandleDialogResult>;
  selectOption(request: ChatBrowserSelectOptionRequest): Promise<boolean>;
  fillForm(request: ChatBrowserFillFormRequest): Promise<ChatBrowserFillFormResult>;
  resizeViewport(request: ChatBrowserResizeRequest): Promise<boolean>;
  consoleMessages(request: ChatBrowserConsoleRequest): ChatBrowserConsoleResult;
  networkRequests(request: ChatBrowserNetworkRequest): ChatBrowserNetworkResult;
  inspectElement(request: ChatBrowserInspectRequest): Promise<ChatBrowserInspectResult>;
  findElements(request: ChatBrowserFindElementsRequest): Promise<ChatBrowserElementsResult>;
  queryElements(request: ChatBrowserQueryRequest): Promise<ChatBrowserElementsResult>;
  snapshotAccessibility(
    browserId: string,
    maxNodes?: number,
    filterRole?: string,
  ): Promise<ChatBrowserSnapshotResult>;
  click(request: ChatBrowserClickRequest): Promise<boolean>;
  typeText(request: ChatBrowserTypeRequest): Promise<boolean>;
  scroll(request: ChatBrowserScrollRequest): Promise<boolean>;
  pressKey(request: ChatBrowserPressKeyRequest): Promise<boolean>;
  waitForText(request: ChatBrowserWaitForRequest): Promise<ChatBrowserWaitForResult | null>;
  importChromeCookies(): Promise<ChromeCookieImportResult>;
  detach(browserId: string, rendererInstanceId?: string): boolean;
  destroyByPane(paneId: string): number;
  reconcilePane(
    paneId: string,
    liveSurfaceIds: ReadonlySet<string>,
    observedAt: number,
    owner: Pick<ChatBrowserSurface, 'workspaceId' | 'chatId'>,
  ): number;
  reconcilePanes(livePaneIds: ReadonlySet<string>, observedAt: number): number;
  destroyAll(): void;
};
