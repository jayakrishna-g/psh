import * as React from 'react';
import type { IconType } from 'react-icons';

import { cn } from '@/lib/utils';

type EmptyStateProps = React.HTMLAttributes<HTMLDivElement> & {
  icon?: IconType;
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
};

function EmptyState({
  className,
  icon: Icon,
  title,
  description,
  actions,
  ...props
}: EmptyStateProps) {
  return (
    <div
      className={cn('flex h-full min-h-40 flex-col items-center justify-center gap-3 p-8 text-center', className)}
      {...props}
    >
      {Icon && <Icon className="size-8 text-muted-foreground/35" aria-hidden />}
      <div className="flex max-w-md flex-col gap-1">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center justify-center gap-2">{actions}</div>}
    </div>
  );
}

type InlineErrorProps = React.HTMLAttributes<HTMLDivElement> & {
  message: React.ReactNode;
};

function InlineError({ className, message, ...props }: InlineErrorProps) {
  return (
    <div className={cn('rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive', className)} {...props}>
      {message}
    </div>
  );
}

export { EmptyState, InlineError };
