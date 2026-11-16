import * as React from 'react';
import { PreviewCard as PreviewCardPrimitive } from '@base-ui/react/preview-card';

import { cn } from '@/lib/utils';
import { MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import { POPUP_TRANSITION_CLASS } from '@/ui/popover';
import { useVisibleOverlay } from './overlay-visibility';

/**
 * Base UI's preview card under shadcn's hover-card names. The delays are set
 * on the card, as Radix took them, and handed to its trigger.
 */
const DelayContext = React.createContext<{ openDelay?: number; closeDelay?: number }>({});

function HoverCard({
  openDelay,
  closeDelay,
  ...props
}: PreviewCardPrimitive.Root.Props & { openDelay?: number; closeDelay?: number }) {
  const visibility = useVisibleOverlay(props);
  return (
    <DelayContext.Provider value={{ openDelay, closeDelay }}>
      <PreviewCardPrimitive.Root {...props} {...visibility} />
    </DelayContext.Provider>
  );
}

function HoverCardTrigger(props: PreviewCardPrimitive.Trigger.Props) {
  const { openDelay, closeDelay } = React.useContext(DelayContext);
  return (
    <PreviewCardPrimitive.Trigger
      data-slot="hover-card-trigger"
      delay={openDelay}
      closeDelay={closeDelay}
      {...props}
    />
  );
}

type HoverCardContentProps = PreviewCardPrimitive.Popup.Props &
  Pick<
    PreviewCardPrimitive.Positioner.Props,
    'side' | 'align' | 'sideOffset' | 'alignOffset' | 'collisionPadding' | 'sticky'
  >;

function HoverCardContent({
  className,
  side = 'bottom',
  align = 'center',
  sideOffset = 4,
  alignOffset,
  collisionPadding,
  sticky,
  ...props
}: HoverCardContentProps) {
  return (
    <PreviewCardPrimitive.Portal>
      <PreviewCardPrimitive.Positioner
        data-floating
        className="z-50"
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        sticky={sticky}
      >
        <PreviewCardPrimitive.Popup
          data-slot="hover-card-content"
          className={cn(MENU_SURFACE_CLASS, POPUP_TRANSITION_CLASS, 'w-64 p-4 outline-hidden', className)}
          {...props}
        />
      </PreviewCardPrimitive.Positioner>
    </PreviewCardPrimitive.Portal>
  );
}

export { HoverCard, HoverCardTrigger, HoverCardContent };
