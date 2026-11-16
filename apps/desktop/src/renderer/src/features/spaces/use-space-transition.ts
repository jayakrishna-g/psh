import { useLayoutEffect, useRef } from 'react';

/** Orient the user after an environment change, without remounting the sidebar. */
export function useSpaceTransition(spaceId: string, spaceIds: string[]) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef(spaceId);
  const animation = useRef<Animation | null>(null);
  const keyboardInput = useRef(false);

  useLayoutEffect(() => {
    const onKey = () => { keyboardInput.current = true; };
    const onPointer = () => { keyboardInput.current = false; };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onPointer, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onPointer, true);
    };
  }, []);

  useLayoutEffect(() => {
    if (previous.current === spaceId) return;
    const direction = spaceIds.indexOf(spaceId) >= spaceIds.indexOf(previous.current) ? 1 : -1;
    previous.current = spaceId;
    const element = ref.current;
    if (!element || typeof element.animate !== 'function') return;
    const keyboard = keyboardInput.current || document.activeElement?.matches(':focus-visible');
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const interrupted = animation.current?.playState === 'running';
    const current = interrupted ? getComputedStyle(element) : null;
    const from = { opacity: current?.opacity ?? '0.45', transform: current?.transform ?? `translateX(${direction * 8}px)` };
    animation.current?.cancel();
    if (keyboard) return;
    animation.current = element.animate(
      reducedMotion
        ? [{ opacity: from.opacity }, { opacity: 1 }]
        : [from, { opacity: 1, transform: 'translateX(0)' }],
      { duration: reducedMotion ? 100 : 180, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
    );
  }, [spaceId, spaceIds]);

  useLayoutEffect(() => () => animation.current?.cancel(), []);
  return ref;
}
