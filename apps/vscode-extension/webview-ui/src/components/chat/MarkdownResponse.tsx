import React, { type ComponentProps } from 'react';
import { Streamdown } from 'streamdown';

import { cn } from '@/lib/utils';

const MARKDOWN_COMPONENTS: ComponentProps<typeof Streamdown>['components'] = {
  ol: ({ children }) => (
    <ol className="ml-4 list-outside list-decimal whitespace-normal">{children}</ol>
  ),
  ul: ({ children }) => (
    <ul className="ml-4 list-outside list-disc whitespace-normal">{children}</ul>
  ),
};

type MarkdownResponseProps = {
  children: string;
  isStreaming?: boolean;
  className?: string;
};

export function MarkdownResponse({ children, isStreaming, className }: MarkdownResponseProps) {
  return (
    <Streamdown
      className={cn(
        'size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
        className,
      )}
      mode={isStreaming ? 'streaming' : 'static'}
      controls={false}
      lineNumbers={false}
      components={MARKDOWN_COMPONENTS}
    >
      {children}
    </Streamdown>
  );
}
