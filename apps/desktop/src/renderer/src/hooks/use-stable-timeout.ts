import * as React from 'react';

function useStableTimeout() {
  const timeoutRef = React.useRef<number | null>(null);

  const clearStableTimeout = React.useCallback(() => {
    if (timeoutRef.current == null) return;
    window.clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
  }, []);

  const setStableTimeout = React.useCallback((callback: () => void, delayMs: number) => {
    clearStableTimeout();
    timeoutRef.current = window.setTimeout(() => {
      timeoutRef.current = null;
      callback();
    }, delayMs);
  }, [clearStableTimeout]);

  React.useEffect(() => clearStableTimeout, [clearStableTimeout]);

  return { clearStableTimeout, setStableTimeout };
}

export { useStableTimeout };
