import { Slider as SliderPrimitive } from '@base-ui/react/slider';

import { cn } from '@/lib/utils';

type SliderProps<Value extends number | readonly number[]> = SliderPrimitive.Root.Props<Value> & {
  variant?: 'default' | 'effort';
  markerCount?: number;
};

function Slider<Value extends number | readonly number[]>({
  className,
  variant = 'default',
  markerCount = 0,
  ...props
}: SliderProps<Value>) {
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      thumbAlignment="edge-client-only"
      className={cn('w-full touch-none select-none', className)}
      data-variant={variant}
      {...props}
    >
      <SliderPrimitive.Control
        className={cn('relative flex w-full items-center', variant === 'effort' ? 'h-8' : 'h-4')}
      >
        <SliderPrimitive.Track
          className={cn(
            'relative w-full grow overflow-hidden rounded-full bg-primary/20',
            variant === 'default' ? 'h-1.5' : 'h-3.5 shadow-inner',
          )}
        >
          <SliderPrimitive.Indicator className="absolute h-full bg-primary" />
          {variant === 'effort' && markerCount > 0 && (
            <span className="pointer-events-none absolute inset-0" aria-hidden>
              {Array.from({ length: markerCount }, (_, index) => (
                <span
                  key={index}
                  data-shape={index % 4 === 0 ? 'glint' : 'dot'}
                  className={cn(
                    'cairnly-effort-spark absolute',
                    index % 4 === 0 ? 'size-1.5' : index % 3 === 0 ? 'size-1' : 'size-0.5',
                  )}
                  style={{
                    left: `${((index + 0.5) / markerCount) * 100 + [-1.2, 0.8, -0.4, 1.1][index % 4]}%`,
                    top: `${[28, 68, 46, 74, 38, 62, 24, 56][index % 8]}%`,
                    animationDelay: `-${index * 190}ms`,
                    animationDuration: `${1600 + (index % 5) * 210}ms`,
                  }}
                />
              ))}
            </span>
          )}
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          className={cn(
            'block rounded-full shadow-sm transition-[box-shadow,transform] has-[:focus-visible]:ring-ring data-disabled:pointer-events-none data-disabled:opacity-50',
            variant === 'default'
              ? 'size-4 border border-primary/50 bg-background has-[:focus-visible]:ring-1'
              : 'size-7 border-2 border-background bg-foreground ring-1 ring-border/40 hover:scale-105 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-offset-2',
          )}
        />
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}

export { Slider };
