import * as React from 'react';
import { cn } from '@/lib/utils';

/**
 * One key as the keyboard labels it (shadcn/ui's Kbd). Keys pressed together
 * go in a KbdGroup: `<KbdGroup><Kbd>Ctrl</Kbd><Kbd>B</Kbd></KbdGroup>`.
 */
function Kbd({ className, ...props }: React.ComponentProps<'kbd'>) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        'pointer-events-none inline-flex h-5 w-fit min-w-5 select-none items-center justify-center gap-1 rounded-sm bg-foreground/[0.07] px-1 font-sans text-xs font-medium leading-none text-muted-foreground',
        '[&_svg:not([class*=size-])]:size-3',
        className,
      )}
      {...props}
    />
  );
}

function KbdGroup({ className, ...props }: React.ComponentProps<'kbd'>) {
  return <kbd data-slot="kbd-group" className={cn('inline-flex items-center gap-1', className)} {...props} />;
}

export { Kbd, KbdGroup };
