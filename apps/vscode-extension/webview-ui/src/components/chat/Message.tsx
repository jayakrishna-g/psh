import React from 'react';

import { cn } from '@/lib/utils';

type MessageProps = React.HTMLAttributes<HTMLDivElement> & {
  from: 'user' | 'assistant' | 'system' | 'status';
};

export function Message({ from, className, children, ...props }: MessageProps) {
  return (
    <div
      className={cn(
        'flex w-full',
        'justify-start',
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          'rounded-lg leading-relaxed transition-all duration-300',
          from === 'user' &&
            'mr-auto w-fit max-w-[min(720px,75%)] bg-primary/10 px-4 py-1.5 text-primary shadow-sm',
          from === 'assistant' && 'w-full px-0 py-4 bg-transparent text-foreground/90',
          from === 'status' &&
            'max-w-full border-l-[3px] border-l-ring/70 border border-border/75 bg-background/85 px-3 py-2',
          from === 'system' &&
            'max-w-full border-l-[3px] border-l-destructive/70 border border-border/75 bg-background/85 px-3 py-2',
        )}
      >
        {children}
      </div>
    </div>
  );
}

export function MessageContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('space-y-2', className)} {...props} />;
}

export function MessageActions({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('mt-1 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity', className)}
      {...props}
    />
  );
}
