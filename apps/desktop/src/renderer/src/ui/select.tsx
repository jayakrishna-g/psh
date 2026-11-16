import * as React from 'react';
import { Select as SelectPrimitive } from '@base-ui/react/select';
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import { MENU_LABEL_CLASS, MENU_SEPARATOR_CLASS, MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import { overlayFinalFocus, type OverlayFocusProps } from './overlay-events';
import { useVisibleOverlay } from './overlay-visibility';
import { POPUP_TRANSITION_CLASS } from './popover';

/**
 * Base UI's select under shadcn's names, with Radix's behaviour where call
 * sites rely on it:
 * - The trigger shows the chosen item's label. Base UI shows the raw value
 *   unless the root is given an `items` map, so the root reads the labels
 *   off the SelectItem elements among its children (an item behind a
 *   component of the caller's shows its value).
 * - Values are strings and `onValueChange` never reports `null`.
 * - The list drops below the trigger rather than over it.
 */
type SelectProps<Value extends string> = Omit<
  SelectPrimitive.Root.Props<Value>,
  'value' | 'defaultValue' | 'onValueChange' | 'multiple'
> & {
  value?: Value | '';
  defaultValue?: Value | '';
  onValueChange?: (value: Value) => void;
};

function Select<Value extends string = string>({
  value,
  defaultValue,
  onValueChange,
  children,
  ...props
}: SelectProps<Value>) {
  const state = useVisibleOverlay(props);
  return (
    <SelectPrimitive.Root
      items={Object.fromEntries(declaredLabels(children))}
      {...props}
      {...state}
      // Radix took '' for "nothing chosen"; Base UI takes null.
      value={value === undefined ? undefined : value === '' ? null : (value as Value)}
      defaultValue={defaultValue === '' ? null : (defaultValue as Value | undefined)}
      onValueChange={(next) => {
        if (next !== null) onValueChange?.(next);
      }}
    >
      {children}
    </SelectPrimitive.Root>
  );
}

function SelectGroup(props: SelectPrimitive.Group.Props) {
  return <SelectPrimitive.Group data-slot="select-group" {...props} />;
}

/** The chosen item's label, or `placeholder`; children override both, as in Radix. */
function SelectValue({ className, ...props }: SelectPrimitive.Value.Props) {
  return <SelectPrimitive.Value data-slot="select-value" className={cn('truncate', className)} {...props} />;
}

function SelectTrigger({ className, children, ...props }: SelectPrimitive.Trigger.Props) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      className={cn(
        // T3 Code's select trigger at its default size.
        "relative flex w-full cursor-pointer select-none items-center justify-between gap-2 whitespace-nowrap rounded-lg border border-input bg-control-field not-dark:bg-clip-padding px-[calc(--spacing(3)-1px)] text-left text-foreground shadow-xs/5 outline-none ring-ring/24 transition-[color,box-shadow,background-color] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-inset aria-invalid:border-destructive/36 data-placeholder:text-placeholder data-disabled:pointer-events-none data-disabled:opacity-64 min-h-8 text-sm [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&>span]:line-clamp-1",
        className,
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon className="flex shrink-0">
        <ChevronDownIcon className="-me-1 size-3.5 opacity-70" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

type SelectContentProps = SelectPrimitive.Popup.Props &
  Pick<OverlayFocusProps, 'onCloseAutoFocus'> &
  Pick<
    SelectPrimitive.Positioner.Props,
    'side' | 'align' | 'sideOffset' | 'alignOffset' | 'collisionPadding' | 'alignItemWithTrigger'
  >;

function SelectContent({
  className,
  children,
  side = 'bottom',
  align = 'start',
  sideOffset = 4,
  alignOffset,
  collisionPadding,
  alignItemWithTrigger = false,
  onCloseAutoFocus,
  ...props
}: SelectContentProps) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Positioner
        data-floating
        className="z-50"
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        alignItemWithTrigger={alignItemWithTrigger}
      >
        <SelectPrimitive.Popup
          data-slot="select-content"
          {...overlayFinalFocus({ onCloseAutoFocus })}
          className={cn(
            MENU_SURFACE_CLASS,
            POPUP_TRANSITION_CLASS,
            'relative max-h-(--available-height) min-w-(--anchor-width) overflow-y-auto overflow-x-hidden p-1 outline-hidden',
            className,
          )}
          {...props}
        >
          <SelectScrollUpButton />
          <SelectPrimitive.List>{children}</SelectPrimitive.List>
          <SelectScrollDownButton />
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  );
}

function SelectScrollUpButton({ className, ...props }: SelectPrimitive.ScrollUpArrow.Props) {
  return (
    <SelectPrimitive.ScrollUpArrow
      className={cn('top-0 z-10 flex w-full cursor-default items-center justify-center py-1', className)}
      {...props}
    >
      <ChevronUpIcon className="h-4 w-4" />
    </SelectPrimitive.ScrollUpArrow>
  );
}

function SelectScrollDownButton({ className, ...props }: SelectPrimitive.ScrollDownArrow.Props) {
  return (
    <SelectPrimitive.ScrollDownArrow
      className={cn('bottom-0 z-10 flex w-full cursor-default items-center justify-center py-1', className)}
      {...props}
    >
      <ChevronDownIcon className="h-4 w-4" />
    </SelectPrimitive.ScrollDownArrow>
  );
}

/** The labels of the SelectItem elements among `children`, however deeply grouped or mapped. */
function declaredLabels(children: React.ReactNode, into = new Map<string, React.ReactNode>()) {
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement<{ value?: unknown; children?: React.ReactNode }>(child)) return;
    if (child.type === SelectItem && typeof child.props.value === 'string') {
      into.set(child.props.value, child.props.children);
    } else {
      declaredLabels(child.props.children, into);
    }
  });
  return into;
}

function SelectLabel({ className, ...props }: SelectPrimitive.GroupLabel.Props) {
  return <SelectPrimitive.GroupLabel data-slot="select-label" className={cn(MENU_LABEL_CLASS, className)} {...props} />;
}

function SelectItem({
  className,
  children,
  value,
  textValue,
  ...props
}: SelectPrimitive.Item.Props & {
  value: string;
  /** What typeahead matches, when the children are not plain text. */
  textValue?: string;
}) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      value={value}
      label={textValue}
      className={cn(
        // T3 Code's select item; the check trails the label.
        "relative flex w-full cursor-pointer select-none items-center rounded-sm py-1 ps-2 pe-8 outline-none data-selected:bg-foreground/[0.08] data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-64 min-h-7 text-sm [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className,
      )}
      {...props}
    >
      <span className="absolute right-2 flex h-3.5 w-3.5 items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <CheckIcon />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  );
}

function SelectSeparator({ className, ...props }: SelectPrimitive.Separator.Props) {
  return <SelectPrimitive.Separator data-slot="select-separator" className={cn(MENU_SEPARATOR_CLASS, className)} {...props} />;
}

export {
  Select,
  SelectGroup,
  SelectValue,
  SelectTrigger,
  SelectContent,
  SelectLabel,
  SelectItem,
  SelectSeparator,
  SelectScrollUpButton,
  SelectScrollDownButton,
};
