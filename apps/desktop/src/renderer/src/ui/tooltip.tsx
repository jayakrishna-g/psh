import * as React from 'react';
import { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip';

import { cn } from '@/lib/utils';
import { GLASS_CHIP_CLASS } from '@/ui/menu-surface';
import { POPUP_TRANSITION_CLASS } from '@/ui/popover';
import { useOverlayVisible, useVisibleOverlay } from './overlay-visibility';

/** Shares the hover delay across tooltips; a second tooltip opens at once. */
function TooltipProvider({
  delayDuration,
  ...props
}: TooltipPrimitive.Provider.Props & { /** ms before a tooltip opens. */ delayDuration?: number }) {
  return <TooltipPrimitive.Provider delay={delayDuration} {...props} />;
}

function Tooltip(props: TooltipPrimitive.Root.Props) {
  const visibility = useVisibleOverlay(props);
  return <TooltipPrimitive.Root {...props} {...visibility} />;
}

function TooltipTrigger(props: TooltipPrimitive.Trigger.Props) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

type TooltipContentProps = TooltipPrimitive.Popup.Props &
  Pick<TooltipPrimitive.Positioner.Props, 'side' | 'align' | 'sideOffset' | 'alignOffset' | 'collisionPadding'>;

function TooltipContent({
  className,
  side = 'top',
  align = 'center',
  sideOffset = 4,
  alignOffset,
  collisionPadding,
  ...props
}: TooltipContentProps) {
  const visible = useOverlayVisible();
  if (!visible) return null;
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        data-floating
        className="z-50"
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
      >
        <TooltipPrimitive.Popup
          data-slot="tooltip-content"
          role="tooltip"
          className={cn(
            'max-w-80 overflow-hidden wrap-anywhere whitespace-normal text-balance rounded-md px-2 py-1 text-xs leading-snug text-popover-foreground data-instant:duration-0',
            POPUP_TRANSITION_CLASS,
            GLASS_CHIP_CLASS,
            className,
          )}
          {...props}
        />
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
