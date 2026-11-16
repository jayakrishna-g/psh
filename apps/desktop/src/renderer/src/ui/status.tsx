import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';
import { Badge } from '@/ui/badge';

const statusToneClasses = {
  muted: 'bg-muted text-muted-foreground border-border',
  success: 'border-success/30 bg-success/10 text-success',
  warning: 'border-warning/30 bg-warning/10 text-warning',
  danger: 'border-destructive/30 bg-destructive/10 text-destructive',
  info: 'border-info/30 bg-info/10 text-info',
  running: 'border-primary/30 bg-primary/10 text-primary',
  connected: 'border-success/30 bg-success/10 text-success',
  disconnected: 'border-muted-foreground/30 bg-muted/60 text-muted-foreground',
} as const;

export type StatusTone = keyof typeof statusToneClasses;

const statusBadgeVariants = cva(
  'inline-flex h-5 max-w-full items-center gap-1 rounded-md border px-1.5 text-xs font-medium leading-none',
  {
    variants: {
      tone: statusToneClasses,
    },
    defaultVariants: {
      tone: 'muted',
    },
  },
);

type StatusBadgeProps = React.ComponentProps<typeof Badge> &
  VariantProps<typeof statusBadgeVariants> & {
    dot?: boolean;
  };

function StatusBadge({ className, tone, dot, children, ...props }: StatusBadgeProps) {
  return (
    <Badge variant="secondary" className={cn(statusBadgeVariants({ tone }), className)} {...props}>
      {dot && <StatusDot tone={tone ?? 'muted'} />}
      <span className="min-w-0 truncate">{children}</span>
    </Badge>
  );
}

type StatusDotProps = React.HTMLAttributes<HTMLSpanElement> & {
  tone?: StatusTone;
  pulse?: boolean;
};

function StatusDot({ className, tone = 'muted', pulse, ...props }: StatusDotProps) {
  const colorClass =
    tone === 'success' || tone === 'connected'
      ? 'bg-success'
      : tone === 'warning'
        ? 'bg-warning'
        : tone === 'danger'
          ? 'bg-destructive'
          : tone === 'info'
            ? 'bg-info'
            : tone === 'running'
              ? 'bg-primary'
              : 'bg-muted-foreground';

  return (
    <span
      aria-hidden
      className={cn('inline-block size-1.5 shrink-0 rounded-full', colorClass, pulse && 'animate-pulse', className)}
      {...props}
    />
  );
}

export { StatusBadge, StatusDot, statusToneClasses };
