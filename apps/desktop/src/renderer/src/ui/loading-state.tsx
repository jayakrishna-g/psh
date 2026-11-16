import * as React from 'react';
import { LoaderIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

type SpinnerProps = React.HTMLAttributes<SVGElement> & {
  label?: string;
};

function Spinner({ className, label = 'Loading', ...props }: SpinnerProps) {
  return (
    <LoaderIcon
      aria-label={label}
      className={cn('size-4 animate-spin text-muted-foreground', className)}
      {...props}
    />
  );
}

type LoadingStateProps = React.HTMLAttributes<HTMLDivElement> & {
  label?: React.ReactNode;
};

function LoadingState({ className, label = 'Loading...', ...props }: LoadingStateProps) {
  return (
    <div className={cn('flex h-full min-h-24 items-center justify-center gap-2 text-xs text-muted-foreground', className)} {...props}>
      <Spinner />
      <span>{label}</span>
    </div>
  );
}

export { Spinner, LoadingState };
