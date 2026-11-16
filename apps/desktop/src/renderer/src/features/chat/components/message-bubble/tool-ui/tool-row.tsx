import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react';
import { ChevronRight } from 'lucide-react';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import { workspaceDisplayPath } from '@/lib/display-path';
import { useChatSession } from '@/features/chat/providers/chat-session-context';
import { useShowToolIcons } from '@/features/settings/lib/transcript-preferences';
import { ToolKindIcon } from './tool-icon';
import { splitPath, type ToolKind } from './tool-kind';
import type { ToolRowTarget } from './tool-row-model';

type ToolRowProps = Omit<ComponentPropsWithoutRef<typeof Button>, 'children'> & {
  kind: ToolKind | 'reasoning' | 'group';
  verb: string;
  target?: ToolRowTarget | null;
  /** The command a described command row runs, quieter after the description. */
  command?: string | null;
  /** MCP server the tool belongs to. */
  server?: string | null;
  /** Trailing facts: diffstat, result count, exit code, "Stopped". */
  meta?: ReactNode;
  /** Live detail after the facts, e.g. a running command's latest output line. */
  trailing?: ReactNode;
  /** The call has not settled; the label shimmers. */
  inFlight: boolean;
  failed?: boolean;
  /** The step the stream is on right now; its label reads a little brighter. */
  active?: boolean;
  /** False when there is nothing to expand (no args, no output). */
  expandable?: boolean;
};

/**
 * The one-line summary every transcript step shares — tool calls, commands,
 * reasoning. A tense-aware verb (after a light icon, when Appearance shows
 * tool icons), what it acted on, and a few trailing facts; a chevron appears
 * on hover and turns while the details are open. Kept quiet: no moving highlight beyond the in-flight shimmer, and
 * anything live stays on this one line so the transcript never jumps.
 * Rendered as the Collapsible trigger, which marks an open panel with `data-panel-open`.
 */
export const ToolRow = forwardRef<HTMLButtonElement, ToolRowProps>(function ToolRow(
  {
    kind,
    verb,
    target,
    command,
    server,
    meta,
    trailing,
    inFlight,
    failed = false,
    active = false,
    expandable = true,
    className,
    ...buttonProps
  },
  ref,
) {
  const showIcon = useShowToolIcons();
  const label = (
    <>
      {showIcon && (
        <ToolKindIcon
          kind={kind}
          className={cn(
            failed ? 'text-destructive/80' : 'text-muted-foreground/55',
            'transition-colors group-hover/tool-row:text-muted-foreground',
          )}
        />
      )}
      <span className={cn('flex min-w-0 items-center gap-1.5', inFlight && 'shimmer')}>
        {verb && <span className={cn('min-w-0 truncate', target && 'shrink-0')}>{verb}</span>}
        {server && (
          <span title={server} className="min-w-0 truncate rounded bg-muted/70 px-1 text-xs leading-4 text-muted-foreground">
            {server}
          </span>
        )}
        {target && <ToolRowTargetText target={target} />}
        {command && (
          <span
            className="terminal-text min-w-0 max-w-xs shrink-[2] truncate font-mono text-xs text-muted-foreground/70"
            title={command}
          >
            {command}
          </span>
        )}
      </span>
    </>
  );

  return (
    <span className="inline-flex max-w-full rounded-md">
      <Button
        ref={ref}
        type="button"
        variant="ghost"
        size="sm"
        data-tool-row={kind}
        data-failed={failed || undefined}
        className={cn(
          'group/tool-row flex h-auto max-w-full items-center gap-1.5 px-0 py-1 text-sm font-normal',
          'text-muted-foreground/75 hover:bg-transparent hover:text-muted-foreground',
          active && 'text-foreground/80',
          className,
        )}
        {...buttonProps}
      >
        {label}
        {meta}
        {trailing}
        {expandable && (
          <ChevronRight
            aria-hidden
            className={cn(
              'size-3 shrink-0 opacity-0 transition-[opacity,transform] duration-200',
              'group-hover/tool-row:opacity-100 group-focus-visible/tool-row:opacity-100',
              'group-data-panel-open/tool-row:rotate-90 group-data-panel-open/tool-row:opacity-100',
            )}
          />
        )}
      </Button>
    </span>
  );
});

/**
 * What a row acted on. A path shows the file name first and its folder
 * quieter after it, relative to the chat's workspace (the full path is in
 * the tooltip); commands and patterns are monospace.
 */
export function ToolRowTargetText({ target }: { target: ToolRowTarget }) {
  const workspaceRoot = useChatSession()?.workspaceRoot;
  if (target.kind === 'path') {
    const { dir, base } = splitPath(workspaceDisplayPath(target.value, workspaceRoot));
    return (
      <span className="flex min-w-0 items-baseline gap-1.5" title={target.value}>
        <span className="min-w-0 truncate text-foreground/85">{base || target.value}</span>
        {dir && <span className="min-w-0 truncate text-xs text-muted-foreground/55">{dir}</span>}
      </span>
    );
  }
  if (target.kind === 'code') {
    return (
      <span
        className="terminal-text min-w-0 max-w-lg truncate font-mono text-xs text-foreground/75"
        title={target.value}
      >
        {target.value}
      </span>
    );
  }
  return (
    <span className="min-w-0 max-w-lg truncate text-foreground/80" title={target.value}>
      {target.value}
    </span>
  );
}

/** Lines added / removed, as `+12 −3`. */
export function ToolDiffStat({ added, removed }: { added: number; removed: number }) {
  if (added === 0 && removed === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
      {added > 0 && <span className="text-success-foreground">+{added}</span>}
      {removed > 0 && <span className="text-destructive-foreground">−{removed}</span>}
    </span>
  );
}

export function ToolRowMetaText({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'destructive' }) {
  return (
    <span
      className={cn(
        'shrink-0 text-xs tabular-nums',
        tone === 'destructive' ? 'text-destructive/85' : 'text-muted-foreground/60',
      )}
    >
      {children}
    </span>
  );
}
