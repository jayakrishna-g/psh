import * as React from 'react';
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu';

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

function ContextMenu({ onOpenChange, children, ...props }: ContextMenuPrimitive.Root.Props) {
  const dismiss = useOverlayDismiss(onOpenChange);
  return (
    <OverlayDismissProvider value={dismiss.handlers}>
      <ContextMenuPrimitive.Root {...props} onOpenChange={dismiss.onOpenChange}>
        {children}
      </ContextMenuPrimitive.Root>
    </OverlayDismissProvider>
  );
}

function ContextMenuTrigger(props: ContextMenuPrimitive.Trigger.Props) {
  return <ContextMenuPrimitive.Trigger data-slot="context-menu-trigger" {...props} />;
}

function ContextMenuContent(props: MenuContentProps) {
  return <MenuContent Positioner={ContextMenuPrimitive.Positioner} {...props} />;
}

function ContextMenuSubContent(props: MenuContentProps) {
  return <MenuContent Positioner={ContextMenuPrimitive.Positioner} side="right" align="start" {...props} />;
}

const ContextMenuPortal = ContextMenuPrimitive.Portal;

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  MenuItem as ContextMenuItem,
  MenuCheckboxItem as ContextMenuCheckboxItem,
  MenuRadioItem as ContextMenuRadioItem,
  MenuLabel as ContextMenuLabel,
  MenuSeparator as ContextMenuSeparator,
  MenuShortcut as ContextMenuShortcut,
  MenuGroup as ContextMenuGroup,
  ContextMenuPortal,
  MenuSub as ContextMenuSub,
  ContextMenuSubContent,
  MenuSubTrigger as ContextMenuSubTrigger,
  MenuRadioGroup as ContextMenuRadioGroup,
};
