/**
 * What the transcript remembers about pages shown inline (`show_html`), across
 * remounts of their frames: a chat switched away from and back, a row scrolled
 * out and in, a page reloaded by its sandbox.
 *
 * - The last height each page reported, so a frame mounts at its real height
 *   and the transcript does not grow under the reader as it loads.
 * - Which pages have already appeared, so a page fades in once: the first time
 *   it is shown live, never again, and never for history.
 *
 * Pure (no React, no aliases) so node:test can import it directly.
 */

const MAX_REMEMBERED = 500;

const heights = new Map<string, number>();
const appeared = new Set<string>();

function remember<T>(store: Map<string, T> | Set<string>, key: string, value?: T): void {
  // Re-inserting moves the key to the newest end; the oldest go first.
  store.delete(key);
  if (store instanceof Map) store.set(key, value as T);
  else store.add(key);
  if (store.size > MAX_REMEMBERED) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
}

export function rememberedInlineHtmlHeight(callId: string): number | undefined {
  return heights.get(callId);
}

export function rememberInlineHtmlHeight(callId: string, height: number): void {
  remember(heights, callId, height);
}

/**
 * Whether the page should fade in as it appears: only the first time, and only
 * for a page shown while the reader watched. Marks it as appeared.
 */
export function inlineHtmlFadesIn(callId: string, live: boolean): boolean {
  const first = !appeared.has(callId);
  remember(appeared, callId);
  return first && live;
}
