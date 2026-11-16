import * as React from 'react';

function useRafThrottle<T extends unknown[]>(callback: (...args: T) => void) {
  const callbackRef = React.useRef(callback);
  const frameRef = React.useRef<number | null>(null);
  const argsRef = React.useRef<T | null>(null);

  React.useLayoutEffect(() => {
    callbackRef.current = callback;
  });

  const cancel = React.useCallback(() => {
    if (frameRef.current == null) return;
    cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    argsRef.current = null;
  }, []);

  const schedule = React.useCallback((...args: T) => {
    argsRef.current = args;
    if (frameRef.current != null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      const latestArgs = argsRef.current;
      argsRef.current = null;
      if (latestArgs) callbackRef.current(...latestArgs);
    });
  }, []);

  React.useEffect(() => cancel, [cancel]);

  return schedule;
}

export { useRafThrottle };
