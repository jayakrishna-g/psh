import React, { useMemo } from 'react';
import { ChevronRight } from 'lucide-react';
import { formatToolLabel, resolveToolLabelLocale } from 'cairnly-runtime-bindings/tool-labels';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible';

type ToolState = 'started' | 'running' | 'completed' | 'error' | 'aborted';

// VS Code launches the webview's Chromium with the editor's display language,
// so `navigator.language` is the user's VS Code language. Resolved through the
// shared helper so both clients map languages to label locales identically.
const LABEL_LOCALE = resolveToolLabelLocale(
  typeof navigator !== 'undefined' ? navigator.language : undefined,
);

type ToolProps = {
  defaultOpen?: boolean;
  children: React.ReactNode;
  className?: string;
};

export function Tool({ defaultOpen = false, children, className }: ToolProps) {
  return (
    <Collapsible defaultOpen={defaultOpen} className={cn('border-0 rounded-none bg-transparent', className)}>
      {children}
    </Collapsible>
  );
}

type ToolHeaderProps = {
  name: string;
  state: ToolState;
  args?: string;
  isActive?: boolean;
  className?: string;
};

export function ToolHeader({
  name,
  state,
  args = '',
  isActive = false,
  className,
}: ToolHeaderProps) {
  const label = useMemo(
    () => formatToolLabel(name, args, state, LABEL_LOCALE),
    [args, name, state],
  );
  // A call cut off mid-turn is settled to `aborted` by the stream session, so
  // in-flight styling can key on the call state alone.
  const isInFlight = state === 'started' || state === 'running';

  return (
    <div className="relative inline-flex max-w-full rounded-md">
      {isActive && (
        <span className="pointer-events-none absolute inset-0 rounded-md bg-gradient-to-r from-transparent via-primary/12 to-transparent animate-sweep" />
      )}
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            'group/tool relative z-10 flex h-auto max-w-full items-center gap-1 px-0 py-1',
            'text-xs font-normal text-muted-foreground/70 hover:bg-transparent hover:text-muted-foreground',
            isActive && 'text-foreground/80',
            className,
          )}
        >
          {label.matched ? (
            <span
              className={cn(
                'flex min-w-0 items-center gap-1.5 truncate',
                isInFlight && 'animate-text-shimmer bg-clip-text text-transparent',
              )}
            >
              <span className="shrink-0">{label.verb}</span>
              {label.arg && (
                <span className="max-w-[min(24rem,60vw)] truncate font-mono text-foreground/70" title={label.arg}>
                  {label.arg}
                </span>
              )}
              {label.stopped && (
                <span className="shrink-0 text-xs text-muted-foreground/60">{label.stopped}</span>
              )}
            </span>
          ) : (
            <span
              className={cn(
                'truncate font-mono',
                isInFlight && 'animate-text-shimmer bg-clip-text text-transparent',
              )}
            >
              {name}
            </span>
          )}
          <ChevronRight
            size={10}
            className="shrink-0 transition-transform duration-200 group-data-[state=open]/tool:rotate-90"
            aria-hidden
          />
          {state === 'error' && <span className="ml-1 text-[0.82em] text-destructive">Error</span>}
        </Button>
      </CollapsibleTrigger>
    </div>
  );
}

export function ToolContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <CollapsibleContent className={cn('flex flex-col gap-1.5 border-t-0 py-0.5 pb-1 pl-4 text-xs', className)} {...props} />;
}

type ToolInputProps = {
  input: string;
  className?: string;
};

export function ToolInput({ input, className }: ToolInputProps) {
  if (!input.trim()) {
    return null;
  }

  let formatted = input;
  try {
    formatted = JSON.stringify(JSON.parse(input), null, 2);
  } catch {
    formatted = input;
  }

  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <div className="text-xs uppercase tracking-wide text-muted-foreground/50">Arguments</div>
      <pre className="m-0 max-h-96 max-w-full overflow-auto rounded border border-border/40 bg-muted/15 p-2 text-xs leading-relaxed text-foreground/60 break-all">
        <code>{formatted}</code>
      </pre>
    </div>
  );
}

type ToolOutputProps = {
  output: string;
  isError?: boolean;
  className?: string;
};

export function ToolOutput({ output, isError, className }: ToolOutputProps) {
  if (!output.trim()) {
    return null;
  }

  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <div className={cn('text-xs uppercase tracking-wide', isError ? 'text-destructive/70' : 'text-muted-foreground/50')}>
        {isError ? 'Error' : 'Result'}
      </div>
      <pre
        className={cn(
          'm-0 max-h-96 max-w-full overflow-auto rounded border p-2 text-xs leading-relaxed break-all',
          isError
            ? 'border-destructive/20 bg-destructive/10 text-destructive'
            : 'border-border/40 bg-muted/15 text-foreground/60',
        )}
      >
        <code>{output}</code>
      </pre>
    </div>
  );
}
