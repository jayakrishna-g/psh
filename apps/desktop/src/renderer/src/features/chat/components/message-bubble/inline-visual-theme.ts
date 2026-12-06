/**
 * The app's theme as full CSS colours, for visuals the agent draws in a reply:
 * pages shown with `show_html` (posted into their sandbox) and ```svg blocks
 * (set on the block's wrapper, so its `var(--chart-1)` is a colour rather than
 * the app's bare HSL channels).
 *
 * Read from the root's computed tokens. Themes and colour modes restyle the
 * root (its class, inline tokens or data-theme), so it is read again whenever
 * those change; the snapshot keeps its identity while nothing did.
 */

import { useSyncExternalStore } from 'react';
import { INLINE_HTML_THEME_TOKENS, inlineHtmlTokenValue, type InlineHtmlTheme } from 'cairnly-runtime-bindings/inline-html';

// Where a page token is read from when the app names it differently: text
// colours as the app draws them (after the user's contrast setting), and
// T3 Code's accent pair, where `--accent` is the brand colour and
// `--accent-surface` the quiet surface the app calls `--accent`.
const SOURCE_TOKENS: Partial<Record<string, string>> = {
  '--foreground': '--contrast-foreground',
  '--muted-foreground': '--contrast-muted-foreground',
  '--accent': '--brand',
  '--accent-foreground': '--brand-foreground',
  '--accent-surface': '--accent',
  '--accent-surface-foreground': '--accent-foreground',
};

// Page tokens the app has no value of its own for, mixed from ones it has.
const DERIVED_TOKENS: Partial<Record<string, (read: (token: string) => string) => string>> = {
  '--destructive-surface': (read) => {
    const [destructive, background] = [read('--destructive'), read('--background')];
    return destructive && background ? `color-mix(in srgb, ${destructive} 14%, ${background})` : '';
  },
};

let snapshot: InlineHtmlTheme | null = null;
let snapshotKey = '';

function readTheme(): InlineHtmlTheme {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const read = (token: string) => {
    const value = style.getPropertyValue(SOURCE_TOKENS[token] ?? token) || style.getPropertyValue(token);
    return value.trim() ? inlineHtmlTokenValue(value) : '';
  };
  const variables: Record<string, string> = {};
  for (const token of INLINE_HTML_THEME_TOKENS) {
    const derive = DERIVED_TOKENS[token];
    const value = derive ? derive(read) : read(token);
    if (value) variables[token] = value;
  }
  const appearance = root.classList.contains('dark') ? 'dark' : 'light';
  const key = `${appearance}|${JSON.stringify(variables)}`;
  if (key !== snapshotKey || !snapshot) {
    snapshotKey = key;
    snapshot = { appearance, variables };
  }
  return snapshot;
}

function subscribe(onChange: () => void): () => void {
  let frame = 0;
  const observer = new MutationObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(onChange);
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  };
}

export function useInlineVisualTheme(): InlineHtmlTheme {
  return useSyncExternalStore(subscribe, readTheme);
}
