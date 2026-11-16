import { useLayoutEffect, useRef, useState } from 'react';

/**
 * A function whose identity never changes and that always calls the latest
 * `fn`, as T3 Code's `useStableCallback`. Give it to memoized children and
 * effect dependencies instead of a fresh closure per render.
 *
 * Only call it from event handlers and effects; during render it would see the
 * previous commit's `fn`. The forwarder is created once and keeps no render
 * scope alive (V8 shares one scope between all closures of a render).
 */
export function useStableCallback<Args extends ReadonlyArray<unknown>, Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(fn);
  useLayoutEffect(() => {
    latest.current = fn;
  });
  const [stable] = useState(() => (...args: Args) => latest.current(...args));
  return stable;
}
