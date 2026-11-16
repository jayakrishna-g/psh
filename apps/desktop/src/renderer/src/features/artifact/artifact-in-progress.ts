/**
 * The artifacts the agent is working on right now: the files a streaming
 * message has created or written, or is writing. An artifact's view uses it
 * to show that the artifact is being built, rather than presenting a
 * half-written file as broken.
 *
 * Each streaming message publishes its own set of paths under a key of its
 * own, and clears it when it stops streaming or goes away, so one message
 * finishing never hides another's work.
 */

import { useSyncExternalStore } from 'react';

const inProgress = new Map<symbol, ReadonlySet<string>>();
const listeners = new Set<() => void>();

/** Paths compare `/`-separated, as tool calls and the runtime may differ. */
function key(path: string): string {
  return path.replaceAll('\\', '/');
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((path) => b.has(path));
}

/** Replace what `owner` is working on; null or empty clears it. */
export function publishArtifactsInProgress(owner: symbol, paths: Iterable<string> | null): void {
  const next = new Set([...(paths ?? [])].map(key));
  const before = inProgress.get(owner);
  if (next.size === 0) {
    if (!before) return;
    inProgress.delete(owner);
  } else {
    if (before && sameSet(before, next)) return;
    inProgress.set(owner, next);
  }
  for (const listener of listeners) listener();
}

export function isArtifactInProgress(path: string): boolean {
  const wanted = key(path);
  for (const paths of inProgress.values()) if (paths.has(wanted)) return true;
  return false;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether the agent is working on the artifact file at `path`. */
export function useArtifactInProgress(path: string): boolean {
  return useSyncExternalStore(subscribe, () => isArtifactInProgress(path));
}
