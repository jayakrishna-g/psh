import * as React from 'react';

import { cn } from '@/lib/utils';
import { Label } from '@/ui/label';

const FieldGroup = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('flex flex-col gap-3', className)} {...props} />
  ),
);
FieldGroup.displayName = 'FieldGroup';

const Field = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('flex flex-col gap-1.5 data-[disabled=true]:opacity-60', className)} {...props} />
  ),
);
Field.displayName = 'Field';

type FieldLabelProps = React.ComponentPropsWithoutRef<typeof Label>;

const FieldLabel = React.forwardRef<React.ElementRef<typeof Label>, FieldLabelProps>(
  ({ className, ...props }, ref) => (
    <Label ref={ref} className={cn('text-xs font-medium text-muted-foreground', className)} {...props} />
  ),
);
FieldLabel.displayName = 'FieldLabel';

const FieldDescription = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLParagraphElement>>(
  ({ className, ...props }, ref) => (
    <p ref={ref} className={cn('text-xs text-muted-foreground', className)} {...props} />
  ),
);
FieldDescription.displayName = 'FieldDescription';

const FieldError = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLParagraphElement>>(
  ({ className, ...props }, ref) => (
    <p ref={ref} className={cn('text-xs text-destructive', className)} {...props} />
  ),
);
FieldError.displayName = 'FieldError';

export { FieldGroup, Field, FieldLabel, FieldDescription, FieldError };
