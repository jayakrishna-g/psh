import React from 'react';
import { CheckIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

export function StepIndicator({
  current,
  steps,
}: {
  current: number;
  steps: string[];
}) {
  return (
    <div className="flex items-center justify-center gap-0 px-6 py-3">
      {steps.map((label, i) => {
        const stepNum = i + 1;
        const isCompleted = stepNum < current;
        const isActive = stepNum === current;
        return (
          <React.Fragment key={stepNum}>
            {i > 0 && (
              <div className={cn('h-px w-8', isCompleted ? 'bg-primary' : 'bg-border')} />
            )}
            <div className="flex items-center gap-1.5">
              <div
                className={cn(
                  'h-6 w-6 rounded-full flex items-center justify-center text-xs font-medium shrink-0',
                  (isCompleted || isActive) && 'bg-primary text-primary-foreground',
                  !isCompleted && !isActive && 'bg-muted text-muted-foreground',
                )}
              >
                {isCompleted ? <CheckIcon className="h-3 w-3" /> : stepNum}
              </div>
              <span className={cn('text-xs', isActive ? 'text-foreground font-medium' : 'text-muted-foreground')}>
                {label}
              </span>
            </div>
          </React.Fragment>
        );
      })}
    </div>
  );
}
