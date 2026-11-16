import * as React from 'react';
import { RenderElement, type RenderProp } from '@/ui/render-element';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

const markerVariants = cva(
  "group/marker relative flex min-h-4 w-full items-center gap-2 text-left text-sm text-muted-foreground [&_svg:not([class*='size-'])]:size-4 [&_a]:underline [&_a]:underline-offset-2 hover:[&_a]:text-foreground",
  {
    variants: {
      variant: {
        default: '',
        separator:
          'before:mr-1 before:h-px before:min-w-0 before:flex-1 before:bg-border after:ml-1 after:h-px after:min-w-0 after:flex-1 after:bg-border',
        border: 'border-b border-border pb-2',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

type MarkerProps = React.ComponentPropsWithoutRef<'div'> &
  VariantProps<typeof markerVariants> & {
    render?: RenderProp;
  };

const Marker = React.forwardRef<HTMLDivElement, MarkerProps>(
  ({ render, className, variant = 'default', ...props }, ref) => {
        return (
      <RenderElement
        as="div"
        render={render}
        ref={ref}
        data-slot="marker"
        data-variant={variant}
        className={cn(markerVariants({ variant, className }))}
        {...props}
      />
    );
  },
);
Marker.displayName = 'Marker';

const MarkerIcon = React.forwardRef<
  HTMLSpanElement,
  React.ComponentPropsWithoutRef<'span'>
>(({ className, ...props }, ref) => (
  <span
    ref={ref}
    data-slot="marker-icon"
    aria-hidden="true"
    className={cn(
      "size-4 shrink-0 [&_svg:not([class*='size-'])]:size-4",
      className,
    )}
    {...props}
  />
));
MarkerIcon.displayName = 'MarkerIcon';

const MarkerContent = React.forwardRef<
  HTMLSpanElement,
  React.ComponentPropsWithoutRef<'span'>
>(({ className, ...props }, ref) => (
  <span
    ref={ref}
    data-slot="marker-content"
    className={cn(
      'min-w-0 wrap-break-word group-data-[variant=separator]/marker:flex-none group-data-[variant=separator]/marker:text-center',
      className,
    )}
    {...props}
  />
));
MarkerContent.displayName = 'MarkerContent';

export { Marker, MarkerIcon, MarkerContent, markerVariants };
