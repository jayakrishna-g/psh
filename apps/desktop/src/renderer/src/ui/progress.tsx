import { Progress as ProgressPrimitive } from '@base-ui/react/progress';

import { cn } from '@/lib/utils';

export type ProgressProps = Omit<ProgressPrimitive.Root.Props, 'value' | 'max'> & {
  value?: number | null;
  max?: number;
  /** Classes for the filled part, e.g. a warning colour. */
  indicatorClassName?: string;
};

function Progress({ className, indicatorClassName, value = 0, max = 100, ...props }: ProgressProps) {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const safeValue = Math.max(0, Math.min(safeMax, value ?? 0));

  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={safeValue}
      max={safeMax}
      className={cn('relative h-2 w-full overflow-hidden rounded-full bg-secondary', className)}
      {...props}
    >
      <ProgressPrimitive.Track className="h-full w-full">
        <ProgressPrimitive.Indicator
          className={cn('h-full bg-primary transition-[width] duration-300 ease-out', indicatorClassName)}
        />
      </ProgressPrimitive.Track>
    </ProgressPrimitive.Root>
  );
}

export { Progress };
