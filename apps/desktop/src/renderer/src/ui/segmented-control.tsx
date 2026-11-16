import * as React from 'react';
import { ToggleGroup, ToggleGroupItem, type ToggleGroupProps } from '@/ui/toggle-group';
import { cn } from '@/lib/utils';

export type SegmentedControlOption<T extends string = string> = {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
};

type SegmentedControlProps<T extends string = string> = Omit<
  Extract<ToggleGroupProps, { type: 'single' }>,
  'type' | 'value' | 'defaultValue' | 'onValueChange'
> & {
  value: T;
  options: readonly SegmentedControlOption<T>[];
  onValueChange: (value: T) => void;
  ariaLabel: string;
  itemClassName?: string;
};

function SegmentedControl<T extends string = string>({
  value,
  options,
  onValueChange,
  ariaLabel,
  className,
  itemClassName,
  ...props
}: SegmentedControlProps<T>) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => {
        if (next) onValueChange(next as T);
      }}
      aria-label={ariaLabel}
      className={cn('max-w-full', className)}
      {...props}
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          disabled={option.disabled}
          className={cn(
            'h-7 min-w-0 max-w-32 rounded-sm px-3 text-xs hover:bg-hover data-pressed:state-selected data-pressed:text-foreground',
            itemClassName,
          )}
        >
          {option.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

export { SegmentedControl };
