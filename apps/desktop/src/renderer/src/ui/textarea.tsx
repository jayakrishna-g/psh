import * as React from 'react';

import { cn } from '@/lib/utils';
import { INPUT_FRAME_CLASS } from './input';

export type TextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement>;

/** T3 Code's textarea look on the `<textarea>` itself (see Input). */
const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      data-slot="textarea"
      className={cn(
        INPUT_FRAME_CLASS,
        'flex min-h-17.5 px-[calc(--spacing(3)-1px)] py-[calc(--spacing(1.5)-1px)] wrap-anywhere',
        className,
      )}
      {...props}
    />
  ),
);
Textarea.displayName = 'Textarea';

export { Textarea };
