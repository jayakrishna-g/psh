import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';
import { AutoResizeTextarea } from '@/ui/auto-resize-textarea';
import { Input } from '@/ui/input';

// shadcn's input-group composition, using the Desktop theme and React 18 refs.
const InputGroup = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & { variant?: 'default' | 'plain' }
>(
  ({ className, variant = 'default', ...props }, ref) => (
    <div
      ref={ref}
      data-slot="input-group"
      data-variant={variant}
      role="group"
      className={cn(
        'group/input-group relative flex w-full items-center rounded-md outline-hidden transition-shadow',
        'has-[>[data-align=block-start]]:flex-col has-[>[data-align=block-end]]:flex-col',
        variant === 'default' && [
          'border border-input bg-background shadow-xs',
          'has-[[data-slot=input-group-control]:focus-visible]:ring-1 has-[[data-slot=input-group-control]:focus-visible]:ring-ring',
          'has-[[data-slot=input-group-control][aria-invalid=true]]:border-destructive',
        ],
        className,
      )}
      {...props}
    />
  ),
);
InputGroup.displayName = 'InputGroup';

const inputGroupAddonVariants = cva(
  'flex shrink-0 items-center gap-2 text-sm text-muted-foreground',
  {
    variants: {
      align: {
        'inline-start': 'order-first pl-3',
        'inline-end': 'order-last pr-3',
        'block-start': 'order-first w-full px-3 pt-3',
        'block-end': 'order-last w-full px-3 pb-3',
      },
    },
    defaultVariants: { align: 'inline-start' },
  },
);

const InputGroupAddon = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof inputGroupAddonVariants>
>(({ className, align = 'inline-start', onClick, ...props }, ref) => (
  <div
    ref={ref}
    data-slot="input-group-addon"
    data-align={align}
    className={cn(inputGroupAddonVariants({ align }), className)}
    onClick={(event) => {
      onClick?.(event);
      if (event.defaultPrevented || (event.target as Element).closest('button')) return;
      event.currentTarget.parentElement
        ?.querySelector<HTMLTextAreaElement | HTMLInputElement>('[data-slot="input-group-control"]')
        ?.focus();
    }}
    {...props}
  />
));
InputGroupAddon.displayName = 'InputGroupAddon';

const InputGroupInput = React.forwardRef<
  HTMLInputElement,
  React.ComponentPropsWithoutRef<typeof Input>
>(({ className, ...props }, ref) => (
  <Input
    ref={ref}
    data-slot="input-group-control"
    className={cn('min-w-0 flex-1 rounded-none border-0 bg-transparent shadow-none focus-visible:ring-0', className)}
    {...props}
  />
));
InputGroupInput.displayName = 'InputGroupInput';

const InputGroupTextarea = React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentPropsWithoutRef<typeof AutoResizeTextarea>
>(({ className, ...props }, ref) => (
  <AutoResizeTextarea
    ref={ref}
    data-slot="input-group-control"
    className={cn(
      'min-w-0 resize-none rounded-none border-0 bg-transparent text-sm shadow-none focus-visible:ring-0',
      className,
    )}
    {...props}
  />
));
InputGroupTextarea.displayName = 'InputGroupTextarea';

export { InputGroup, InputGroupAddon, InputGroupInput, InputGroupTextarea };
