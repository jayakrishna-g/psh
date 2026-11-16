import { useCallback, useRef } from 'react';

/** The composer row's height, written on its parent for the transcript to read. */
export const COMPOSER_DOCK_HEIGHT_VAR = '--composer-dock-height';

/**
 * The composer floats over the foot of the transcript, as T3 Code's glass
 * composer does, so replies scroll on under it. The transcript pads its end,
 * and the jump button rises, by the composer row's height, which this ref
 * keeps in a CSS variable on the row's parent: a draft that grows a line
 * never re-renders the chat.
 */
export function useComposerDockRef() {
  const observerRef = useRef<ResizeObserver | null>(null);
  return useCallback((element: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    const host = element?.parentElement;
    if (!element || !host) return;
    const write = () => {
      host.style.setProperty(COMPOSER_DOCK_HEIGHT_VAR, `${Math.ceil(element.getBoundingClientRect().height)}px`);
    };
    write();
    const observer = new ResizeObserver(write);
    observer.observe(element);
    observerRef.current = observer;
  }, []);
}
