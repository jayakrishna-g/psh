import React, { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible';
import { Button } from '@/components/ui/button';
import { MarkdownResponse } from './MarkdownResponse';

type ReasoningProps = {
  isStreaming?: boolean;
  children: React.ReactNode;
  className?: string;
};

export function Reasoning({ isStreaming = false, children, className }: ReasoningProps) {
  const [isOpen, setIsOpen] = useState(isStreaming);

  useEffect(() => {
    if (isStreaming) {
      setIsOpen(true);
    }
  }, [isStreaming]);

  return (
    <Collapsible open={isOpen} onOpenChange={setIsOpen} className={cn('border-0 rounded-none bg-transparent', className)}>
      {children}
    </Collapsible>
  );
}

type ReasoningTriggerProps = {
  isStreaming?: boolean;
  className?: string;
};

export function ReasoningTrigger({ isStreaming, className }: ReasoningTriggerProps) {
  return (
    <CollapsibleTrigger asChild>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={cn(
          'group/reason relative z-10 flex h-auto items-center gap-1.5 px-0 py-1',
          'text-[13px] font-normal leading-5 text-muted-foreground/80 hover:bg-transparent hover:text-muted-foreground',
          className,
        )}
      >
        <span className={cn(isStreaming && 'animate-text-shimmer')}>
          {isStreaming ? 'Thinking...' : 'Thought process'}
        </span>
        <ChevronRight
          size={10}
          className="shrink-0 transition-transform duration-200 group-data-[state=open]/reason:rotate-90"
          aria-hidden
        />
      </Button>
    </CollapsibleTrigger>
  );
}

type ReasoningContentProps = {
  children: string;
  className?: string;
};

export function ReasoningContent({ children, className }: ReasoningContentProps) {
  return (
    <CollapsibleContent
      className={cn(
        'border-t-0 pb-2 pl-4 pr-2 pt-1',
        'text-[13px] leading-6 text-muted-foreground/80',
        className,
      )}
    >
      <MarkdownResponse
        isStreaming={false}
        className={cn(
          'leading-6',
          '[&_p]:my-1.5 [&_li]:my-1',
          '[&_ol]:my-2 [&_ol]:space-y-1',
          '[&_ul]:my-2 [&_ul]:space-y-1',
        )}
      >
        {children}
      </MarkdownResponse>
    </CollapsibleContent>
  );
}
