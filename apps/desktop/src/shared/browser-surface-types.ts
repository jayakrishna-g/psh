export type ChatBrowserLoadingState = 'idle' | 'loading' | 'failed';

/**
 * The zoom levels the page-zoom buttons step through, as Chromium zoom factors.
 * Shared so the toolbar and the main process agree on what "one step" means.
 */
export const BROWSER_ZOOM_STEPS = [
  0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3,
] as const;

export const DEFAULT_BROWSER_ZOOM = 1;

/** The next zoom step in `direction`, clamped to the ends of the ladder. */
export function steppedBrowserZoom(current: number, direction: 1 | -1): number {
  const steps = BROWSER_ZOOM_STEPS;
  // Nearest step to where we are now — the current factor may be off-ladder if
  // it was restored from a page that Chromium zoomed itself.
  let nearest = 0;
  for (let i = 1; i < steps.length; i++) {
    if (Math.abs(steps[i] - current) < Math.abs(steps[nearest] - current)) nearest = i;
  }
  const next = Math.min(steps.length - 1, Math.max(0, nearest + direction));
  return steps[next];
}

/**
 * Stable, globally-unique key for a native browser view.
 *
 * A dockview panel id (`surfaceId`) is only unique within its own mini-dock, so
 * it needs scoping — but scoping it by *pane* made the key unstable, because a
 * pane is only where a tab is currently displayed. A chat reopened in another
 * pane restored the same panel under a new key, so the same panel registered
 * twice and whatever the first key created became unreachable.
 *
 * Scoping by chat instead makes the key hold still for the life of the tab: a
 * tab belongs to one chat and never moves between chats, while the pane it is
 * shown in may change freely. Both the renderer (when registering) and the main
 * process (when opening via MCP) derive it the same way so they always agree.
 */
export function nativeBrowserId(chatId: string, surfaceId: string): string {
  return `${chatId}::${surfaceId}`;
}

export type ChatBrowserBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
};

/** Match tally for the find bar, mirrored from Electron's `found-in-page`. */
export type ChatBrowserFindMatches = {
  activeMatchOrdinal: number;
  matches: number;
};

export type ChatBrowserSurface = {
  browserId: string;
  surfaceId: string;
  paneId: string;
  workspaceId: string;
  chatId: string;
  url: string;
  title?: string;
  favicon?: string;
  loadingState: ChatBrowserLoadingState;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string | null;
  /** Chromium zoom factor for the page (1 = 100%). */
  zoomFactor?: number;
  /** Present only while a find is active. */
  findMatches?: ChatBrowserFindMatches | null;
  /** The most recent JS dialog this page raised, and how it was answered. */
  lastDialog?: ChatBrowserDialogRecord | null;
  /**
   * True while the agent is driving this tab through an MCP browser tool.
   * Set only for agent-originated calls (the MCP tool router), never for the
   * user's own navigation, so the UI can show who is at the wheel.
   */
  agentBusy?: boolean;
};

export type ChatBrowserDialogRecord = {
  /** `alert`, `confirm` or `prompt`. */
  type: string;
  message: string;
  /** Whether it was accepted; an `alert` has nothing to accept and is always true. */
  answered: boolean;
};

export type ChatBrowserHandleDialogRequest = {
  browserId: string;
  /** Accept (OK) rather than dismiss (Cancel) for dialogs from now on. */
  accept: boolean;
  /** Text to answer a `prompt` with; ignored for other dialog types. */
  promptText?: string;
};

export type ChatBrowserHandleDialogResult = {
  browserId: string;
  /** False when the page has no shim yet (e.g. nothing loaded). */
  applied: boolean;
  accept: boolean;
  lastDialog?: ChatBrowserDialogRecord;
} | null;

export type ChatBrowserSelectOptionRequest = {
  browserId: string;
  /** The `<select>` element, from a snapshot or find/query. */
  ref: string;
  /**
   * Option values to select. More than one only has an effect on a multiple
   * select; the first is used otherwise.
   */
  values: string[];
};

export type ChatBrowserFormField = {
  /** The field, from a snapshot or find/query. */
  ref: string;
  /** Value to set. For a checkbox or radio, "true"/"false" toggles it. */
  value: string;
};

export type ChatBrowserFillFormRequest = {
  browserId: string;
  fields: ChatBrowserFormField[];
};

export type ChatBrowserFillFormResult = {
  browserId: string;
  /** How many fields were set. */
  filled: number;
  /** Refs that could not be resolved or were not fillable. */
  failed: string[];
} | null;

export type ChatBrowserResizeRequest = {
  browserId: string;
  width: number;
  height: number;
};

/** One console entry or uncaught error from the page. */
export type ChatBrowserConsoleEntry = {
  /** `log`, `info`, `warn`, `error`, `debug`, or `exception` for uncaught throws. */
  level: string;
  text: string;
  /** Source location, when the page reported one. */
  url?: string;
  lineNumber?: number;
  /** Present for errors and uncaught exceptions. */
  stack?: string;
  /** Epoch millis. */
  at: number;
};

export type ChatBrowserConsoleRequest = {
  browserId: string;
  /** Keep only this level, e.g. `error`. */
  level?: string;
  limit?: number;
};

export type ChatBrowserConsoleResult = {
  browserId: string;
  url: string;
  entries: ChatBrowserConsoleEntry[];
  /** Entries dropped because the buffer filled. */
  dropped: number;
} | null;

/** One network request the page made. */
export type ChatBrowserNetworkEntry = {
  method: string;
  url: string;
  /** Absent while still in flight, or when the request failed outright. */
  status?: number;
  statusText?: string;
  mimeType?: string;
  /** Chromium's resource type, e.g. `Document`, `XHR`, `Script`. */
  resourceType?: string;
  /** True when the request failed rather than returning a response. */
  failed?: boolean;
  errorText?: string;
  /** Wall time from request to completion, when both were seen. */
  durationMs?: number;
  at: number;
};

export type ChatBrowserNetworkRequest = {
  browserId: string;
  /** Only requests that failed or returned status >= 400. */
  problemsOnly?: boolean;
  limit?: number;
};

export type ChatBrowserNetworkResult = {
  browserId: string;
  url: string;
  requests: ChatBrowserNetworkEntry[];
  dropped: number;
} | null;

export type ChatBrowserInspectRequest = {
  browserId: string;
  /** The element, from a snapshot or browser_find/browser_query. */
  ref: string;
};

export type ChatBrowserInspectResult = {
  browserId: string;
  ref: string;
  tag?: string;
  /** Viewport-relative box. */
  box?: { x: number; y: number; width: number; height: number };
  /** A curated set of computed styles — the ones layout bugs turn on. */
  styles?: Record<string, string>;
  /**
   * Content larger than the box, i.e. the element is clipping or scrolling.
   * The usual cause of "my text is cut off".
   */
  overflowing?: boolean;
  /** Rendered at all: has a box, is not `display:none`/`visibility:hidden`. */
  visible?: boolean;
} | null;

export type ChatBrowserOpenRequest = {
  paneId?: string | null;
  workspaceId: string;
  chatId: string;
  url: string;
  /** Open the tab without focusing it. See `DockControlPanelOpenRequest`. */
  background?: boolean;
};

/** The one persistent session every browser tab shares, in every chat. */
export const CHAT_BROWSER_PARTITION = 'persist:cairnly-browser';

export type ChatBrowserRegisterRequest = ChatBrowserOpenRequest & {
  paneId: string;
  browserId: string;
  surfaceId: string;
  rendererInstanceId: string;
  surfaceVisible?: boolean;
  /**
   * The panel's own background colour (`#rrggbb`), so the view paints the app's
   * surface colour instead of white in the gap before the page's first paint.
   * Supplied by the renderer because only it knows the active theme.
   */
  backgroundColor?: string;
  /**
   * Set when the page lives in a renderer `<webview>` rather than a native view
   * the main process creates: the guest's `getWebContentsId()`, so main drives
   * that page instead. Main checks it is a browser-partition guest of the app
   * window before adopting it.
   */
  webContentsId?: number;
};

export type ChatBrowserZoomRequest = {
  browserId: string;
  zoomFactor: number;
};

export type ChatBrowserFindRequest = {
  browserId: string;
  text: string;
  /** False searches backwards from the active match. */
  forward?: boolean;
  /**
   * True starts/recomputes the search when text changes; false advances within
   * the existing search. Translated to Electron's misleading `findNext` option.
   */
  recompute?: boolean;
};

export type ChatBrowserStopFindRequest = {
  browserId: string;
};

export type ChatBrowserBoundsRequest = {
  browserId: string;
  /** Identifies the mount authorized to present this tab. */
  rendererInstanceId: string;
  /** Monotonic within that mount; rejects delayed layout and hide reports. */
  sequence: number;
  bounds: ChatBrowserBounds;
};

export type BrowserChromeCommand = 'address' | 'find' | 'bookmark' | 'history' | 'new-tab' | 'reload' | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'toggle-bookmarks';

export type ChatBrowserNavigateRequest = {
  browserId: string;
  url: string;
};

export type ChatBrowserDetachRequest = {
  browserId: string;
  rendererInstanceId?: string;
};

export type ChatBrowserCaptureScreenshotRequest = {
  browserId: string;
};

export type ChatBrowserCaptureScreenshotResult = {
  dataUrl: string;
} | null;

export type ChatBrowserAccessibilityNode = {
  /**
   * Opaque handle for acting on this element (click / type / scroll). Present
   * only for nodes backed by a real DOM element; a container-only accessibility
   * node has none. Stable within the current document — retake the snapshot
   * after a navigation.
   */
  ref?: string;
  role?: string;
  name?: string;
  value?: string;
};

export type ChatBrowserSnapshotRequest = {
  browserId: string;
  maxNodes?: number;
};

export type ChatBrowserSnapshotResult = {
  browserId: string;
  url: string;
  title?: string;
  nodes: ChatBrowserAccessibilityNode[];
} | null;

/**
 * One element located by `browser_find` / `browser_query`.
 *
 * `ref` is the same handle the accessibility snapshot hands out, so a located
 * element can be passed straight to click / type / scroll without the caller
 * ever dealing in coordinates.
 */
export type ChatBrowserElement = {
  ref?: string;
  /** Lowercase tag name, e.g. `button`. */
  tag?: string;
  /** Explicit ARIA role when the element carries one. */
  role?: string;
  /** Visible text, trimmed and truncated. */
  text?: string;
  /**
   * A fixed, allowlisted set of attributes — never every attribute on the node.
   * The allowlist is the point: it keeps this a query rather than a way to read
   * arbitrary page state.
   */
  attributes?: Record<string, string>;
};

export type ChatBrowserFindElementsRequest = {
  browserId: string;
  /** Visible text to look for. */
  text: string;
  /** Whole trimmed text must equal `text`, rather than merely contain it. */
  exact?: boolean;
  limit?: number;
};

export type ChatBrowserQueryRequest = {
  browserId: string;
  /** A CSS selector, evaluated with `querySelectorAll`. */
  selector: string;
  limit?: number;
};

export type ChatBrowserElementsResult = {
  browserId: string;
  url: string;
  matches: ChatBrowserElement[];
  /** More elements matched than `limit` allowed through. */
  truncated: boolean;
} | null;

/**
 * Click an element by its snapshot `ref` (preferred — a real hit-tested click on
 * the element centre), or at raw viewport pixels `x`/`y` (for clicks derived
 * from a screenshot). Exactly one form is expected.
 */
export type ChatBrowserClickRequest = {
  browserId: string;
  ref?: string;
  x?: number;
  y?: number;
};

export type ChatBrowserTypeRequest = {
  browserId: string;
  text: string;
  /** Focus this element (from a snapshot) before typing; omit to type into
   *  whatever already holds focus. */
  ref?: string;
};

/**
 * Scroll a `ref` into view (handles elements inside nested scroll containers),
 * or scroll the view by a wheel delta when no ref is given.
 */
export type ChatBrowserScrollRequest = {
  browserId: string;
  ref?: string;
  deltaX?: number;
  deltaY?: number;
};

export type ChatBrowserPressKeyRequest = {
  browserId: string;
  key: string;
};

export type ChatBrowserWaitForRequest = {
  browserId: string;
  text: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type ChatBrowserWaitForResult = {
  browserId: string;
  text: string;
  found: boolean;
  elapsedMs: number;
};
