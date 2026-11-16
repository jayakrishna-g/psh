import * as React from 'react';
import { RenderElement, type RenderProp } from '@/ui/render-element';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';

const attachmentVariants = cva(
  'group/attachment relative flex max-w-full min-w-0 shrink-0 flex-wrap border border-border/60 bg-card/80 text-card-foreground shadow-xs transition-colors hover:has-[>a,>button]:border-border hover:has-[>a,>button]:bg-hover data-[state=error]:border-destructive/30 data-[state=idle]:border-dashed',
  {
    variants: {
      size: {
        default: 'gap-3 rounded-lg p-3',
        sm: 'gap-2 rounded-md p-2',
        xs: 'min-h-8 flex-nowrap gap-1.5 rounded-md px-2 py-0.5',
      },
      orientation: {
        horizontal: 'items-center',
        vertical: 'flex-col',
      },
    },
    defaultVariants: {
      size: 'default',
      orientation: 'horizontal',
    },
  },
);

type AttachmentState = 'idle' | 'uploading' | 'processing' | 'error' | 'done';

function Attachment({
  className,
  state = 'done',
  size = 'default',
  orientation = 'horizontal',
  ...props
}: React.ComponentProps<'div'> &
  VariantProps<typeof attachmentVariants> & {
    state?: AttachmentState;
  }) {
  return (
    <div
      data-slot="attachment"
      data-state={state}
      data-size={size}
      data-orientation={orientation}
      className={cn(attachmentVariants({ size, orientation }), className)}
      {...props}
    />
  );
}

const attachmentMediaVariants = cva(
  'relative flex aspect-square shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted/70 text-muted-foreground group-data-[state=error]/attachment:bg-destructive/10 group-data-[state=error]/attachment:text-destructive [&_svg]:pointer-events-none',
  {
    variants: {
      variant: {
        icon: 'size-10 group-data-[size=sm]/attachment:size-8 group-data-[size=xs]/attachment:size-5 group-data-[size=xs]/attachment:rounded-sm [&>svg]:group-data-[size=xs]/attachment:size-4',
        image:
          'w-full bg-muted [&>img]:aspect-square [&>img]:w-full [&>img]:object-cover',
        thumbnail:
          'size-10 bg-muted group-data-[size=sm]/attachment:size-8 group-data-[size=xs]/attachment:size-5 group-data-[size=xs]/attachment:rounded-sm [&>img]:size-full [&>img]:object-cover',
      },
    },
    defaultVariants: {
      variant: 'icon',
    },
  },
);

function AttachmentMedia({
  className,
  variant = 'icon',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof attachmentMediaVariants>) {
  return (
    <div
      data-slot="attachment-media"
      data-variant={variant}
      className={cn(attachmentMediaVariants({ variant }), className)}
      {...props}
    />
  );
}

function AttachmentContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="attachment-content"
      className={cn('flex max-w-full min-w-0 flex-1 flex-col justify-center', className)}
      {...props}
    />
  );
}

function AttachmentTitle({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="attachment-title"
      className={cn(
        'block max-w-full min-w-0 truncate text-sm font-medium leading-5 group-data-[size=xs]/attachment:text-xs group-data-[size=xs]/attachment:leading-4 group-data-[state=processing]/attachment:shimmer group-data-[state=uploading]/attachment:shimmer',
        className,
      )}
      {...props}
    />
  );
}

function AttachmentDescription({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="attachment-description"
      className={cn(
        'mt-0.5 block max-w-full min-w-0 truncate text-xs leading-4 text-muted-foreground group-data-[state=error]/attachment:text-destructive/80',
        className,
      )}
      {...props}
    />
  );
}

function AttachmentActions({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="attachment-actions"
      className={cn('relative z-20 flex shrink-0 items-center', className)}
      {...props}
    />
  );
}

function AttachmentAction({
  className,
  variant,
  size = 'icon-xs',
  ...props
}: React.ComponentProps<typeof Button>) {
  return (
    <Button
      data-slot="attachment-action"
      variant={variant ?? 'ghost'}
      size={size}
      className={className}
      {...props}
    />
  );
}

function AttachmentTrigger({
  className,
  render,
  type,
  ...props
}: React.ComponentProps<'button'> & { render?: RenderProp }) {
    return (
    <RenderElement
      as="button"
      render={render}
      data-slot="attachment-trigger"
      type={render ? undefined : (type ?? 'button')}
      className={cn(
        'absolute inset-0 z-10 rounded-[inherit] outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
        className,
      )}
      {...props}
    />
  );
}

function AttachmentGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="attachment-group"
      className={cn(
        'flex min-w-0 snap-x snap-mandatory gap-2 overflow-x-auto overscroll-x-contain pb-1 *:data-[slot=attachment]:flex-none *:data-[slot=attachment]:snap-start',
        className,
      )}
      {...props}
    />
  );
}

export {
  Attachment,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentContent,
  AttachmentTitle,
  AttachmentDescription,
  AttachmentActions,
  AttachmentAction,
  AttachmentTrigger,
  attachmentVariants,
};
export type { AttachmentState };
