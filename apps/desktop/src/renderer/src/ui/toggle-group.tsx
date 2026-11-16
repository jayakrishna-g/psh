import * as React from 'react';
import { Toggle as TogglePrimitive } from '@base-ui/react/toggle';
import { ToggleGroup as ToggleGroupPrimitive } from '@base-ui/react/toggle-group';
import type { VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';
import { toggleVariants } from '@/ui/toggle';

const ToggleGroupContext = React.createContext<VariantProps<typeof toggleVariants> & { single?: boolean }>({
  size: 'default',
  variant: 'default',
});

type ToggleGroupBaseProps = Omit<
  ToggleGroupPrimitive.Props,
  'value' | 'defaultValue' | 'onValueChange' | 'multiple'
> &
  VariantProps<typeof toggleVariants> & { appearance?: 'segmented' | 'plain' };

/**
 * `type="single"` keeps one value as a string, '' when nothing is pressed, as
 * Radix did; `type="multiple"` takes the array Base UI uses. A single group is
 * a radio group to assistive tech, as Radix exposed it: Base UI would announce
 * each item as a pressed toggle.
 */
export type ToggleGroupProps =
  | (ToggleGroupBaseProps & {
      type: 'single';
      value?: string;
      defaultValue?: string;
      onValueChange?: (value: string) => void;
    })
  | (ToggleGroupBaseProps & {
      type: 'multiple';
      value?: string[];
      defaultValue?: string[];
      onValueChange?: (value: string[]) => void;
    });

const asArray = (value: string | string[] | undefined) =>
  value === undefined ? undefined : Array.isArray(value) ? value : value ? [value] : [];

function ToggleGroup({
  className,
  variant,
  size,
  appearance = 'segmented',
  children,
  type,
  value,
  defaultValue,
  onValueChange,
  ...props
}: ToggleGroupProps) {
  const multiple = type === 'multiple';
  return (
    <ToggleGroupPrimitive
      data-slot="toggle-group"
      role={multiple ? undefined : 'radiogroup'}
      multiple={multiple}
      value={asArray(value)}
      defaultValue={asArray(defaultValue)}
      onValueChange={(next: string[]) => {
        if (multiple) (onValueChange as ((value: string[]) => void) | undefined)?.(next);
        else (onValueChange as ((value: string) => void) | undefined)?.(next[0] ?? '');
      }}
      className={cn(
        'inline-flex items-center',
        appearance === 'segmented' && 'rounded-md border bg-muted p-0.5',
        className,
      )}
      {...props}
    >
      <ToggleGroupContext.Provider value={{ variant, size, single: !multiple }}>{children}</ToggleGroupContext.Provider>
    </ToggleGroupPrimitive>
  );
}

function ToggleGroupItem({
  className,
  children,
  variant,
  size,
  ...props
}: TogglePrimitive.Props<string> & VariantProps<typeof toggleVariants>) {
  const context = React.useContext(ToggleGroupContext);
  return (
    <TogglePrimitive
      data-slot="toggle-group-item"
      className={cn(
        toggleVariants({ variant: context.variant || variant, size: context.size || size }),
        className,
      )}
      {...props}
      render={
        context.single
          ? (itemProps, state) => <button {...itemProps} role="radio" aria-checked={state.pressed} aria-pressed={undefined} />
          : props.render
      }
    >
      {children}
    </TogglePrimitive>
  );
}

export { ToggleGroup, ToggleGroupItem };
