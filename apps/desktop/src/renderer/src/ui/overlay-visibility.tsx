import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const OverlayVisibility = createContext<boolean | null>(null);

/** Retained surfaces keep their contents mounted, not their portalled controls. */
export function OverlayVisibilityProvider({ visible, children }: { visible: boolean; children: ReactNode }) {
  const parentVisible = useContext(OverlayVisibility);
  return <OverlayVisibility.Provider value={(parentVisible ?? true) && visible}>{children}</OverlayVisibility.Provider>;
}

/** Portal content must disappear with its owner, without a cross-Space exit
 * animation. Unscoped app overlays keep their normal animation behavior. */
export function useOverlayVisible(): boolean {
  return useContext(OverlayVisibility) ?? true;
}

// Radix roots report `(open)`, Base UI roots `(open, details)`; the hook passes whatever came.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each root's own details type must be accepted and passed through unchanged
type OpenChange = (open: boolean, ...details: any[]) => void;

type OverlayOpenProps<Change extends OpenChange> = {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: Change;
};

/** Keep the controlled/uncontrolled API while dismissing hidden owners. */
export function useVisibleOverlay<Change extends OpenChange>({ open, defaultOpen = false, onOpenChange }: OverlayOpenProps<Change>) {
  const scope = useContext(OverlayVisibility);
  const visible = scope ?? true;
  const controlled = open !== undefined;
  const [localOpen, setLocalOpen] = useState(defaultOpen && visible);
  const requestedOpen = open ?? localOpen;
  const change = useRef(onOpenChange);
  useLayoutEffect(() => { change.current = onOpenChange; }, [onOpenChange]);
  const setOpen = useCallback((next: boolean, ...details: unknown[]) => {
    if (next && !visible) return;
    if (!controlled) setLocalOpen(next);
    change.current?.(next, ...details);
  }, [controlled, visible]);
  useEffect(() => {
    if (!visible && requestedOpen) setOpen(false);
  }, [requestedOpen, setOpen, visible]);
  // Gate during render, before notifying controlled owners in the effect.
  return scope === null
    ? { open, defaultOpen, onOpenChange }
    : { open: visible && requestedOpen, onOpenChange: setOpen as Change };
}
