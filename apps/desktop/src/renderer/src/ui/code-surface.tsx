import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

/** The shared surface for code and command results in chat. */
export function CodeSurface({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('overflow-hidden rounded-lg border border-border/60 bg-muted/20', className)} {...props} />;
}
