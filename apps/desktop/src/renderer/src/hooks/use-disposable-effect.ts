import * as React from 'react';

type Disposable = (() => void) | { dispose: () => void } | { unsubscribe: () => void };

function dispose(value: Disposable | void | null | undefined) {
  if (!value) return;
  if (typeof value === 'function') {
    value();
  } else if ('dispose' in value) {
    value.dispose();
  } else {
    value.unsubscribe();
  }
}

function useDisposableEffect(factory: () => Disposable | Disposable[] | void, deps: React.DependencyList) {
  React.useEffect(() => {
    const result = factory();
    return () => {
      if (Array.isArray(result)) {
        for (const item of result) dispose(item);
      } else {
        dispose(result);
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export { useDisposableEffect };
