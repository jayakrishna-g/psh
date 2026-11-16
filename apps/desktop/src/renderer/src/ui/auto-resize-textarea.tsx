import * as React from 'react';

import { Textarea, type TextareaProps } from '@/ui/textarea';

type AutoResizeTextareaProps = TextareaProps & {
  maxHeight?: number;
};

function resize(element: HTMLTextAreaElement, maxHeight: number) {
  element.style.height = 'auto';
  element.style.height = `${Math.min(element.scrollHeight, maxHeight)}px`;
}

const AutoResizeTextarea = React.forwardRef<HTMLTextAreaElement, AutoResizeTextareaProps>(
  ({ maxHeight = 200, onChange, value, defaultValue, ...props }, forwardedRef) => {
    const localRef = React.useRef<HTMLTextAreaElement | null>(null);

    const setRef = React.useCallback(
      (node: HTMLTextAreaElement | null) => {
        localRef.current = node;
        if (typeof forwardedRef === 'function') {
          forwardedRef(node);
        } else if (forwardedRef) {
          forwardedRef.current = node;
        }
      },
      [forwardedRef],
    );

    React.useLayoutEffect(() => {
      if (localRef.current) resize(localRef.current, maxHeight);
    }, [defaultValue, maxHeight, value]);

    return (
      <Textarea
        ref={setRef}
        value={value}
        defaultValue={defaultValue}
        onChange={(event) => {
          resize(event.currentTarget, maxHeight);
          onChange?.(event);
        }}
        {...props}
      />
    );
  },
);
AutoResizeTextarea.displayName = 'AutoResizeTextarea';

export { AutoResizeTextarea };
