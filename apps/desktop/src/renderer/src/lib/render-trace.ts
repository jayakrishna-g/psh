/**
 * TEMPORARY render-trace instrumentation for the streaming re-render audit.
 * Remove this file and its call sites once the cause is pinned down.
 *
 * Enable in the Electron DevTools console:
 *
 *   localStorage.setItem('cairnly-render-trace', '1');   // then reload (Cmd+R)
 *
 * Every render of a traced component bumps a `console.count` bucket
 * (`render:<label>: N`). After ~15s with a chatty background shell, the
 * counts say exactly which components re-rendered and how often:
 *
 *   - `render:ChatShell` growing  → the whole chat area re-renders (bug).
 *   - only `render:BgPanel` / one `render:BgCard:*` growing → healthy:
 *     only the panel and the shell whose output changed re-render.
 *
 * Disable:  localStorage.removeItem('cairnly-render-trace');  // then reload
 */
import { useRef } from 'react';

let enabled: boolean | null = null;

function tracingEnabled(): boolean {
  if (enabled !== null) return enabled;
  try {
    enabled = window.localStorage.getItem('cairnly-render-trace') === '1';
  } catch {
    enabled = false;
  }
  return enabled;
}

export function useRenderTrace(label: string): void {
  const count = useRef(0);
  count.current += 1;
  if (tracingEnabled()) {
    console.count(`render:${label}`);
  }
}
