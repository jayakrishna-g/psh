import * as React from 'react';
import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { CheckIcon, ChevronRightIcon, CircleIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import { MENU_LABEL_CLASS, MENU_SEPARATOR_CLASS, MENU_SHORTCUT_CLASS, MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import {
  overlayFinalFocus,
  useRegisterOverlayDismiss,
  type OverlayDismissProps,
  type OverlayEvent,
  type OverlayFocusProps,
} from './overlay-events';
import { POPUP_TRANSITION_CLASS } from './popover';

/**
 * The parts dropdown and context menus share. Base UI builds both from the
 * same Menu parts; the wrappers in dropdown-menu.tsx and context-menu.tsx add
 * their own root, trigger and positioner and re-export these under shadcn's
 * names.
 */

// T3 Code's menu item: taller rows with base text at window widths below
// `sm`, the dense desktop size above, the accent fill when highlighted.
const ITEM_CLASS =
  "relative flex cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-foreground outline-none data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-64 min-h-7 text-sm [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0";

/** Leading icons sit a touch outside the padding and in the muted tone, as in T3. */
const ITEM_ICON_CLASS =
  "[&>svg]:-mx-0.5 [&>svg:not([class*='opacity-'])]:opacity-80 [&>svg:not([class*='text-'])]:text-muted-foreground";

type SelectProps = {
  /**
   * Runs when the item is chosen by pointer or keyboard. Call
   * `event.preventDefault()` to keep the menu open.
   */
  onSelect?: (event: OverlayEvent) => void;
};

/** `onSelect` on top of Base UI's `onClick`, which closes the menu unless its handler is prevented. */
function selectHandler<E extends React.MouseEvent>(
  onSelect: SelectProps['onSelect'],
  onClick: ((event: E) => void) | undefined,
) {
  if (!onSelect) return onClick;
  return (event: E & { preventBaseUIHandler?: () => void }) => {
    onClick?.(event);
    let prevented = false;
    const selection: OverlayEvent = {
      preventDefault() {
        event.preventBaseUIHandler?.();
        prevented = true;
      },
      get defaultPrevented() {
        return prevented;
      },
      target: event.target,
      detail: { originalEvent: event.nativeEvent },
    };
    onSelect(selection);
  };
}

export function MenuItem({
  className,
  inset,
  variant = 'default',
  textValue,
  onSelect,
  onClick,
  ...props
}: MenuPrimitive.Item.Props &
  SelectProps & {
    inset?: boolean;
    variant?: 'default' | 'destructive';
    /** What typeahead matches, when the children are not plain text. */
    textValue?: string;
  }) {
  return (
    <MenuPrimitive.Item
      data-slot="menu-item"
      data-variant={variant}
      label={textValue}
      className={cn(
        ITEM_CLASS,
        ITEM_ICON_CLASS,
        inset && 'ps-8',
        variant === 'destructive' &&
          'text-destructive-foreground data-highlighted:text-destructive-foreground [&>svg:not([class*=text-])]:text-current',
        className,
      )}
      onClick={selectHandler(onSelect, onClick)}
      {...props}
    />
  );
}

/** Checkbox and radio items close the menu when chosen, as Radix's did. */
export function MenuCheckboxItem({
  className,
  children,
  closeOnClick = true,
  onSelect,
  onClick,
  ...props
}: MenuPrimitive.CheckboxItem.Props & SelectProps) {
  return (
    <MenuPrimitive.CheckboxItem
      data-slot="menu-checkbox-item"
      closeOnClick={closeOnClick}
      className={cn(ITEM_CLASS, 'ps-8 pe-2', className)}
      onClick={selectHandler(onSelect, onClick)}
      {...props}
    >
      <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
        <MenuPrimitive.CheckboxItemIndicator>
          <CheckIcon className="h-4 w-4" />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  );
}

export function MenuRadioItem({
  className,
  children,
  closeOnClick = true,
  indicator = 'dot',
  onSelect,
  onClick,
  ...props
}: MenuPrimitive.RadioItem.Props & SelectProps & {
  /** dot: a dot before the label; check: a check mark after it (T3 Code's pickers). */
  indicator?: 'dot' | 'check';
}) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="menu-radio-item"
      closeOnClick={closeOnClick}
      className={cn(ITEM_CLASS, indicator === 'check' ? 'gap-2 px-2' : 'ps-8 pe-2', className)}
      onClick={selectHandler(onSelect, onClick)}
      {...props}
    >
      {indicator === 'dot' && (
        <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
          <MenuPrimitive.RadioItemIndicator>
            <CircleIcon className="h-2 w-2 fill-current" />
          </MenuPrimitive.RadioItemIndicator>
        </span>
      )}
      {children}
      {indicator === 'check' && (
        <MenuPrimitive.RadioItemIndicator className="ms-auto flex shrink-0 items-center self-center">
          <CheckIcon className="size-3.5" />
        </MenuPrimitive.RadioItemIndicator>
      )}
    </MenuPrimitive.RadioItem>
  );
}

/**
 * Base UI's radio group, as a wrapper rather than its own function: this file
 * also exports components, and a bare re-export of a non-component stops fast
 * refresh working for them.
 */
export function MenuRadioGroup(props: MenuPrimitive.RadioGroup.Props) {
  return <MenuPrimitive.RadioGroup {...props} />;
}

export function MenuGroup(props: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot="menu-group" {...props} />;
}

/** A heading inside the menu. A plain element: Base UI's group label only works inside a group. */
export function MenuLabel({ className, inset, ...props }: React.ComponentProps<'div'> & { inset?: boolean }) {
  return <div data-slot="menu-label" className={cn(MENU_LABEL_CLASS, inset && 'ps-8', className)} {...props} />;
}

export function MenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
  return <MenuPrimitive.Separator data-slot="menu-separator" className={cn(MENU_SEPARATOR_CLASS, className)} {...props} />;
}

export function MenuShortcut({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return <span className={cn(MENU_SHORTCUT_CLASS, className)} {...props} />;
}

/** Base UI's submenu root, wrapped for the same fast-refresh reason as `MenuRadioGroup`. */
export function MenuSub(props: MenuPrimitive.SubmenuRoot.Props) {
  return <MenuPrimitive.SubmenuRoot {...props} />;
}

export function MenuSubTrigger({
  className,
  inset,
  textValue,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & { inset?: boolean; textValue?: string }) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="menu-sub-trigger"
      label={textValue}
      className={cn(
        ITEM_CLASS,
        ITEM_ICON_CLASS,
        'data-popup-open:bg-accent data-popup-open:text-accent-foreground',
        inset && 'ps-8',
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon size="1em" className="ml-auto" />
    </MenuPrimitive.SubmenuTrigger>
  );
}

export type MenuPositionProps = Pick<
  MenuPrimitive.Positioner.Props,
  'side' | 'align' | 'sideOffset' | 'alignOffset' | 'collisionPadding' | 'collisionAvoidance' | 'sticky' | 'anchor'
>;

export type MenuContentProps = MenuPrimitive.Popup.Props &
  MenuPositionProps &
  Pick<OverlayFocusProps, 'onCloseAutoFocus'> &
  OverlayDismissProps;

/**
 * The floating panel: portal, positioner and popup. `Positioner` is the
 * dropdown's or the context menu's own.
 */
export function MenuContent({
  Positioner,
  className,
  side,
  align,
  sideOffset,
  alignOffset,
  collisionPadding,
  collisionAvoidance,
  sticky,
  anchor,
  onCloseAutoFocus,
  onEscapeKeyDown,
  onPointerDownOutside,
  onFocusOutside,
  onInteractOutside,
  ...props
}: MenuContentProps & { Positioner: React.ElementType }) {
  useRegisterOverlayDismiss({ onEscapeKeyDown, onPointerDownOutside, onFocusOutside, onInteractOutside });
  return (
    <MenuPrimitive.Portal>
      <Positioner
        data-floating
        className="z-50"
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        collisionAvoidance={collisionAvoidance}
        sticky={sticky}
        anchor={anchor}
      >
        <MenuPrimitive.Popup
          data-slot="menu-content"
          {...overlayFinalFocus({ onCloseAutoFocus })}
          className={cn(
            MENU_SURFACE_CLASS,
            POPUP_TRANSITION_CLASS,
            'max-h-(--available-height) min-w-[min(10rem,calc(100vw-2rem))] overflow-y-auto overflow-x-hidden p-1 outline-hidden',
            className,
          )}
          {...props}
        />
      </Positioner>
    </MenuPrimitive.Portal>
  );
}
