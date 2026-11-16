/**
 * What a page's `window.open` / `target=_blank` is allowed to become.
 *
 * Split out of `BrowserViewManager` so the decision can be tested without
 * Electron — the manager imports `electron-log`, and this is the one part of
 * popup handling that is pure branching worth pinning.
 */

/** Where a page's request to open something should end up. */
export type WindowOpenDecision =
  /** Hand to the OS: a non-http(s) scheme belongs to whichever app owns it. */
  | { kind: 'external' }
  /** A new tab in the chat's side panel. */
  | { kind: 'tab'; background: boolean }
  /** A real child window, sharing the browser session. */
  | { kind: 'window' };

/**
 * Chromium dispositions that mean "a tab", as opposed to "a window".
 *
 * `target=_blank` and a plain `window.open(url)` report `foreground-tab`; a
 * modified click (cmd/ctrl/middle) reports `background-tab`. `window.open` with
 * window features reports `new-window` instead, which is what popup-based OAuth
 * uses — that genuinely needs to be a window, because it talks back through
 * `window.opener` and then closes itself.
 */
const TAB_DISPOSITIONS = new Set(['foreground-tab', 'background-tab']);

export function decideWindowOpen(details: {
  url: string;
  disposition: string;
}): WindowOpenDecision {
  if (!isHttpUrl(details.url)) return { kind: 'external' };
  if (TAB_DISPOSITIONS.has(details.disposition)) {
    return { kind: 'tab', background: details.disposition === 'background-tab' };
  }
  return { kind: 'window' };
}

/**
 * http(s) only.
 *
 * Anything else — `mailto:`, `slack:`, `file:` — is handed to the OS rather than
 * given a BrowserWindow, which would be a needless attack surface.
 */
export function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
