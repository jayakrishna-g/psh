import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

export type DesktopTitleBarSlot = {
  title?: ReactNode;
  titleLabel?: string;
  right?: ReactNode;
};

type DesktopTitleBarSlotContextValue = {
  setSlot: (id: symbol, slot: DesktopTitleBarSlot | null) => void;
  clearSlot: (id: symbol) => void;
  setTitleTarget: (element: HTMLDivElement | null) => void;
  setRightTarget: (element: HTMLDivElement | null) => void;
};

const DesktopTitleBarSlotWriterContext = createContext<DesktopTitleBarSlotContextValue | null>(null);
const DesktopTitleBarSlotValueContext = createContext<DesktopTitleBarSlot | null>(null);
const DesktopTitleBarPortalContext = createContext<{
  activeId: symbol | null;
  titleTarget: HTMLDivElement | null;
  rightTarget: HTMLDivElement | null;
} | null>(null);

export function DesktopTitleBarSlotProvider({ children }: { children: ReactNode }) {
  // Stack of active consumers, ordered oldest → newest. The most recently set
  // entry owns the title bar; when it clears (e.g. a split-view pane closes or a
  // PageHeader unmounts), the next most-recent entry resurfaces instead of the
  // bar going blank. A single `entry` (last-writer-wins) lost the survivor.
  // TODO: Add an explicit activation path for dock panes so titlebar ownership
  // follows focus rather than render/update recency in split view.
  const [entries, setEntries] = useState<Array<{ id: symbol; slot: DesktopTitleBarSlot }>>([]);
  const [titleTarget, setTitleTarget] = useState<HTMLDivElement | null>(null);
  const [rightTarget, setRightTarget] = useState<HTMLDivElement | null>(null);

  const setSlot = useCallback((id: symbol, slot: DesktopTitleBarSlot | null) => {
    setEntries((current) => {
      const index = current.findIndex((entry) => entry.id === id);
      if (!slot) {
        if (index === -1) return current;
        return [...current.slice(0, index), ...current.slice(index + 1)];
      }
      // No-op when this id already owns the bar with the same slot value.
      if (index === current.length - 1 && current[index]?.slot === slot) return current;
      const without = index === -1
        ? current
        : [...current.slice(0, index), ...current.slice(index + 1)];
      return [...without, { id, slot }];
    });
  }, []);

  const clearSlot = useCallback((id: symbol) => {
    setEntries((current) => {
      const index = current.findIndex((entry) => entry.id === id);
      return index === -1 ? current : [...current.slice(0, index), ...current.slice(index + 1)];
    });
  }, []);

  const activeEntry = entries.length > 0 ? entries[entries.length - 1] : null;
  const activeSlot = activeEntry?.slot ?? null;
  const activeId = activeEntry?.id ?? null;
  const portal = useMemo(() => ({ activeId, titleTarget, rightTarget }), [activeId, titleTarget, rightTarget]);

  const value = useMemo<DesktopTitleBarSlotContextValue>(
    () => ({ setSlot, clearSlot, setTitleTarget, setRightTarget }),
    [setSlot, clearSlot],
  );

  return (
    <DesktopTitleBarSlotWriterContext.Provider value={value}>
      <DesktopTitleBarSlotValueContext.Provider value={activeSlot}>
        <DesktopTitleBarPortalContext.Provider value={portal}>
          {children}
        </DesktopTitleBarPortalContext.Provider>
      </DesktopTitleBarSlotValueContext.Provider>
    </DesktopTitleBarSlotWriterContext.Provider>
  );
}

/** Render the returned portals in the owning page, preserving its React providers. */
export function useDesktopTitleBarSlot(slot: DesktopTitleBarSlot | null): ReactNode {
  const context = useContext(DesktopTitleBarSlotWriterContext);
  const portal = useContext(DesktopTitleBarPortalContext);
  const idRef = useRef<symbol | undefined>(undefined);
  if (!idRef.current) idRef.current = Symbol('desktop-titlebar-slot');

  useEffect(() => {
    const id = idRef.current!;
    if (!context) return;
    context.setSlot(id, slot);
    return () => context.clearSlot(id);
  }, [context, slot]);

  if (!slot || portal?.activeId !== idRef.current) return null;
  return <>
    {portal.titleTarget && slot.title != null && createPortal(slot.title, portal.titleTarget)}
    {portal.rightTarget && slot.right != null && createPortal(slot.right, portal.rightTarget)}
  </>;
}

export function useDesktopTitleBarSlotValue(): DesktopTitleBarSlot | null {
  return useContext(DesktopTitleBarSlotValueContext);
}

/** The root shell supplies DOM targets, but never renders another page's React nodes. */
export function DesktopTitleBarSlotTarget({ side }: { side: 'title' | 'right' }) {
  const context = useContext(DesktopTitleBarSlotWriterContext);
  return <div className="contents" ref={side === 'title' ? context?.setTitleTarget : context?.setRightTarget} />;
}
