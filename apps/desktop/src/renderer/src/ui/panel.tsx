import * as React from 'react';

import { cn } from '@/lib/utils';

const PanelShell = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('flex h-full min-h-0 flex-col bg-background', className)} {...props} />
  ),
);
PanelShell.displayName = 'PanelShell';

const PanelHeader = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('flex h-8 shrink-0 items-center gap-1.5 border-b border-border/40 bg-card/40 px-2', className)}
      {...props}
    />
  ),
);
PanelHeader.displayName = 'PanelHeader';

const PanelTitle = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('min-w-0 flex-1 truncate text-xs font-semibold', className)} {...props} />
  ),
);
PanelTitle.displayName = 'PanelTitle';

const PanelToolbar = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('ml-auto flex min-w-0 items-center gap-1', className)} {...props} />
  ),
);
PanelToolbar.displayName = 'PanelToolbar';

const PanelBody = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('min-h-0 flex-1', className)} {...props} />
  ),
);
PanelBody.displayName = 'PanelBody';

export { PanelShell, PanelHeader, PanelTitle, PanelToolbar, PanelBody };
