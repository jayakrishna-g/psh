import * as React from 'react';
import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import { useRender } from '@base-ui/react/use-render';

import { cn } from '@/lib/utils';
import { MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import {
  OverlayDismissProvider,
  overlayFocus,
  useOverlayDismiss,
  useRegisterOverlayDismiss,
  type OverlayDismissProps,
  type OverlayFocusProps,
} from './overlay-events';

/** How every floating panel enters and leaves: a short fade and scale from its anchor. */
export const POPUP_TRANSITION_CLASS =
  'origin-(--transform-origin) transition-[opacity,scale] duration-150 data-starting-style:scale-98 data-starting-style:opacity-0 data-ending-style:scale-98 data-ending-style:opacity-0';

type Anchor = PopoverPrimitive.Positioner.Props['anchor'];
const AnchorContext = React.createContext<{ anchor: Anchor; setAnchor: (anchor: Anchor) => void } | null>(null);

function Popover({ onOpenChange, children, ...props }: PopoverPrimitive.Root.Props) {
  const dismiss = useOverlayDismiss(onOpenChange);
  const [anchor, setAnchorState] = React.useState<Anchor>(undefined);
  // An anchor may itself be a function, which useState would call as an updater.
  const setAnchor = React.useCallback((next: Anchor) => setAnchorState(() => next), []);
  return (
    <OverlayDismissProvider value={dismiss.handlers}>
      <AnchorContext.Provider value={{ anchor, setAnchor }}>
        <PopoverPrimitive.Root {...props} onOpenChange={dismiss.onOpenChange}>
          {children}
        </PopoverPrimitive.Root>
      </AnchorContext.Provider>
    </OverlayDismissProvider>
  );
}

function PopoverTrigger(props: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

type VirtualAnchor = { getBoundingClientRect: () => DOMRect };

/**
 * Positions the popover against something other than its trigger: the element
 * given as `render`, or a virtual element such as a text selection.
 */
function PopoverAnchor({
  virtualRef,
  render,
  children,
}: {
  virtualRef?: React.RefObject<VirtualAnchor | null>;
  render?: React.ReactElement;
  children?: React.ReactNode;
}) {
  const setAnchor = React.useContext(AnchorContext)?.setAnchor;
  React.useLayoutEffect(() => {
    if (!setAnchor || !virtualRef) return;
    // A function anchor is read on every position update, so it follows the selection.
    setAnchor((() => virtualRef.current) as Anchor);
    return () => setAnchor(undefined);
  }, [setAnchor, virtualRef]);
  const ref = React.useCallback(
    (element: HTMLElement | null) => {
      if (!virtualRef) setAnchor?.(element ?? undefined);
    },
    [setAnchor, virtualRef],
  );
  return useRender({ render, ref, props: { children }, enabled: !virtualRef && render !== undefined });
}

type PositionProps = Pick<
  PopoverPrimitive.Positioner.Props,
  'side' | 'align' | 'sideOffset' | 'alignOffset' | 'collisionPadding' | 'collisionAvoidance' | 'sticky' | 'anchor'
>;

type PopoverContentProps = PopoverPrimitive.Popup.Props &
  PositionProps &
  OverlayFocusProps &
  OverlayDismissProps & {
    variant?: 'default' | 'input';
    keepMounted?: boolean;
  };

function PopoverContent({
  className,
  side = 'bottom',
  align = 'center',
  sideOffset = 4,
  alignOffset,
  collisionPadding,
  collisionAvoidance,
  sticky,
  anchor,
  variant = 'default',
  keepMounted,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  onPointerDownOutside,
  onFocusOutside,
  onInteractOutside,
  ...props
}: PopoverContentProps) {
  useRegisterOverlayDismiss({ onEscapeKeyDown, onPointerDownOutside, onFocusOutside, onInteractOutside });
  const anchored = React.useContext(AnchorContext)?.anchor;
  return (
    <PopoverPrimitive.Portal keepMounted={keepMounted}>
      <PopoverPrimitive.Positioner
        data-floating
        className="z-50"
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        collisionAvoidance={collisionAvoidance}
        sticky={sticky}
        anchor={anchor ?? anchored}
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          data-variant={variant}
          {...overlayFocus({ onOpenAutoFocus, onCloseAutoFocus })}
          className={cn(
            MENU_SURFACE_CLASS,
            POPUP_TRANSITION_CLASS,
            'w-72 outline-hidden',
            variant === 'input'
              ? 'p-0 has-[[data-slot=input-group-control]:focus-visible]:ring-1 has-[[data-slot=input-group-control]:focus-visible]:ring-ring'
              : 'p-4',
            className,
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}

function PopoverClose(props: PopoverPrimitive.Close.Props) {
  return <PopoverPrimitive.Close data-slot="popover-close" {...props} />;
}

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor, PopoverClose };
