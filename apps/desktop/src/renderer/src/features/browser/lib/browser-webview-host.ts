/**
 * Browser tabs hosted in `<webview>` elements (`CAIRNLY_BROWSER_WEBVIEW=1`).
 *
 * A native `WebContentsView` is composited above the whole window, so the app
 * has to hide it, and paint a screenshot in its place, whenever anything is
 * drawn over the page. A `<webview>` is part of this document instead: it
 * stacks with the app by CSS, so menus, dialogs and tooltips simply cover it.
 *
 * The elements live here, in one layer at the top of `body`, rather than in the
 * panels that show them. A `<webview>` that is removed from the DOM, or moved
 * within it, reloads or loses its page, and panels unmount on every chat switch
 * — but the page must survive that, because the agent may still be driving it.
 * Panels only say where their tab should appear (`present`), or that it is not
 * on screen now (`park`). Deliberately not React: a re-render or a StrictMode
 * double mount must never be able to move one of these nodes.
 *
 * A parked page keeps painting, behind an opaque cover under the app. A guest
 * moved off screen or hidden stops producing frames, and the agent's
 * screenshots and snapshots of a background tab need them.
 */
import { CHAT_BROWSER_PARTITION } from '@shared/browser-surface-types';
import { getElectronAPI } from '@/lib/rpc';

type WebviewElement = HTMLElement & { getWebContentsId(): number };

type HostedWebview = {
  element: WebviewElement;
  webContentsId: Promise<number>;
  /** Size of the slot it was last shown in, so a parked page keeps its viewport. */
  size: { width: number; height: number } | null;
};

export type BrowserWebviewBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** Above the app's own content, below its overlays (`z-30` toolbars, `z-50` popups). */
const PRESENTED_Z_INDEX = '20';
const PARKED_Z_INDEX = '-2';
const COVER_Z_INDEX = '-1';
/** Viewport of a page the agent opened in the background, before it is ever shown. */
const DEFAULT_PARKED_SIZE = { width: 1280, height: 800 };

const hosted = new Map<string, HostedWebview>();
let layer: HTMLDivElement | null = null;

export function isWebviewBrowserMode(): boolean {
  try {
    return getElectronAPI()?.browserSurfaceMode === 'webview';
  } catch {
    return false;
  }
}

function hostLayer(): HTMLDivElement {
  if (layer?.isConnected) return layer;
  layer = document.createElement('div');
  layer.dataset.browserWebviewHost = '';
  const cover = document.createElement('div');
  cover.className = 'bg-background';
  Object.assign(cover.style, {
    position: 'fixed',
    inset: '0',
    zIndex: COVER_Z_INDEX,
    pointerEvents: 'none',
  });
  layer.append(cover);
  // First in `body`, so every portal after it paints above at equal z-index.
  document.body.prepend(layer);
  return layer;
}

/**
 * The tab's `<webview>`, created on first use, and its guest's webContents id
 * once attached — what main needs to adopt the page.
 */
export function ensureBrowserWebview(browserId: string): Promise<number> {
  const existing = hosted.get(browserId);
  if (existing) return existing.webContentsId;

  const element = document.createElement('webview') as WebviewElement;
  element.setAttribute('partition', CHAT_BROWSER_PARTITION);
  // Main navigates once it adopts the guest; this only gets it attached.
  element.setAttribute('src', 'about:blank');
  // Without it the guest refuses window.open before main's window-open
  // handler, which turns popups into tabs, ever sees the request.
  element.setAttribute('allowpopups', '');
  element.dataset.browserId = browserId;
  // Guests are transparent: in the gap before first paint, and on pages with no
  // background of their own, the app would show through. A native view gets the
  // app's surface colour for the same reason (`setBackgroundColor`).
  element.className = 'bg-background';
  Object.assign(element.style, { position: 'fixed', display: 'flex' });

  // Not `did-attach`: `getWebContentsId()` throws until the first `dom-ready`.
  const webContentsId = new Promise<number>((resolve) => {
    element.addEventListener('dom-ready', () => resolve(element.getWebContentsId()), { once: true });
  });
  // Main closed the page (tab closed, pane gone) or the guest went away:
  // the element is an empty frame now, so it goes too.
  element.addEventListener('destroyed', () => {
    if (hosted.get(browserId)?.element !== element) return;
    hosted.delete(browserId);
    element.remove();
  });

  const entry: HostedWebview = { element, webContentsId, size: null };
  hosted.set(browserId, entry);
  park(entry);
  hostLayer().append(element);
  return webContentsId;
}

/** Show the tab's page exactly over a panel's slot, in viewport CSS pixels. */
export function presentBrowserWebview(browserId: string, bounds: BrowserWebviewBounds): void {
  const entry = hosted.get(browserId);
  if (!entry) return;
  entry.size = { width: bounds.width, height: bounds.height };
  Object.assign(entry.element.style, {
    left: `${bounds.x}px`,
    top: `${bounds.y}px`,
    width: `${bounds.width}px`,
    height: `${bounds.height}px`,
    zIndex: PRESENTED_Z_INDEX,
    pointerEvents: 'auto',
  });
}

/** Take the tab's page off screen, keeping it alive and painting. */
export function parkBrowserWebview(browserId: string): void {
  const entry = hosted.get(browserId);
  if (entry) park(entry);
}

export function focusBrowserWebview(browserId: string): boolean {
  const entry = hosted.get(browserId);
  if (!entry || entry.element.style.zIndex !== PRESENTED_Z_INDEX) return false;
  entry.element.focus();
  return true;
}

function park(entry: HostedWebview): void {
  const { element } = entry;
  // A parked page must not keep keyboard focus it can no longer show.
  if (document.activeElement === element) element.blur();
  const size = entry.size ?? {
    width: Math.min(DEFAULT_PARKED_SIZE.width, window.innerWidth),
    height: Math.min(DEFAULT_PARKED_SIZE.height, window.innerHeight),
  };
  Object.assign(element.style, {
    left: '0px',
    top: '0px',
    width: `${size.width}px`,
    height: `${size.height}px`,
    zIndex: PARKED_Z_INDEX,
    pointerEvents: 'none',
  });
}
