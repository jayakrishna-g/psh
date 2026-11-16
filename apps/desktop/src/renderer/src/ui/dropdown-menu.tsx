import * as React from 'react';
import { Menu as MenuPrimitive } from '@base-ui/react/menu';

import { cn } from '@/lib/utils';
import {
  MenuCheckboxItem,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuShortcut,
  MenuSub,
  MenuSubTrigger,
  type MenuContentProps,
} from './menu-parts';
import { OverlayDismissProvider, useOverlayDismiss } from './overlay-events';
import { useVisibleOverlay } from './overlay-visibility';

function DropdownMenu({ children, ...props }: MenuPrimitive.Root.Props) {
  const state = useVisibleOverlay(props);
  const dismiss = useOverlayDismiss(state.onOpenChange);
  return (
    <OverlayDismissProvider value={dismiss.handlers}>
      <MenuPrimitive.Root {...props} {...state} onOpenChange={dismiss.onOpenChange}>
        {children}
      </MenuPrimitive.Root>
    </OverlayDismissProvider>
  );
}

function DropdownMenuTrigger(props: MenuPrimitive.Trigger.Props) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;
}

function DropdownMenuContent({ sideOffset = 4, align = 'center', ...props }: MenuContentProps) {
  return <MenuContent Positioner={MenuPrimitive.Positioner} sideOffset={sideOffset} align={align} {...props} />;
}

// Portalled like the menu itself: the surface's backdrop-filter makes the
// parent menu the containing block of a nested one, so its scroll overflow
// would clip a submenu that opens beside it.
function DropdownMenuSubContent({ className, sideOffset = 0, alignOffset = -6, ...props }: MenuContentProps) {
  return (
    <MenuContent
      Positioner={MenuPrimitive.Positioner}
      side="right"
      align="start"
      sideOffset={sideOffset}
      alignOffset={alignOffset}
      className={cn('max-h-none', className)}
      {...props}
    />
  );
}

const DropdownMenuPortal = MenuPrimitive.Portal;

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  MenuItem as DropdownMenuItem,
  MenuCheckboxItem as DropdownMenuCheckboxItem,
  MenuRadioItem as DropdownMenuRadioItem,
  MenuLabel as DropdownMenuLabel,
  MenuSeparator as DropdownMenuSeparator,
  MenuShortcut as DropdownMenuShortcut,
  MenuGroup as DropdownMenuGroup,
  DropdownMenuPortal,
  MenuSub as DropdownMenuSub,
  DropdownMenuSubContent,
  MenuSubTrigger as DropdownMenuSubTrigger,
  MenuRadioGroup as DropdownMenuRadioGroup,
};
