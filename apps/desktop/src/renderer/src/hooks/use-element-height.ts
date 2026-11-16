import * as React from 'react';

/** An element's live border-box height in CSS pixels; 0 while there is none. */
function useElementHeight(element: Element | null): number {
  const [height, setHeight] = React.useState(0);

  React.useLayoutEffect(() => {
    if (!element) {
      setHeight(0);
      return;
    }
    const observer = new ResizeObserver(([entry]) => {
      setHeight(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  return height;
}

export { useElementHeight };
