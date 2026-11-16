import type { ComponentProps } from 'react';

import { cn } from '@/lib/utils';

/** A plain label: Base UI has no standalone one outside Field. */
function Label({ className, ...props }: ComponentProps<'label'>) {
  return (
    <label
      data-slot="label"
      className={cn(
        'text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70 peer-data-disabled:cursor-not-allowed peer-data-disabled:opacity-70',
        className,
      )}
      {...props}
    />
  );
}

export { Label };
