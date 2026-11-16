import { Eye, SquareTerminal } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { AgentState } from '@/features/chat/lib/subagent-view';
import type { TerminalState } from '@/features/chat/lib/task-chips';

/**
 * The marks that say what is running for a chat, in one ring: a subagent's own
 * face, a background terminal's glyph, a watch's eye. The same 20px ring, the
 * same corner dot for how it is doing, and an eye on the top corner when the
 * agent is waiting on it.
 */
export type GlyphTone = 'active' | 'waiting' | 'done' | 'failed' | 'stopped';

const DOT_BY_TONE: Record<GlyphTone, string> = {
  active: 'bg-primary',
  waiting: 'bg-warning',
  done: 'bg-success',
  failed: 'bg-destructive',
  stopped: 'bg-muted-foreground/60',
};

export function agentTone(state: AgentState): GlyphTone {
  switch (state) {
    case 'waiting': return 'waiting';
    case 'done': return 'done';
    case 'failed': return 'failed';
    case 'stopped': return 'stopped';
    default: return 'active';
  }
}

export function terminalTone(state: TerminalState): GlyphTone {
  switch (state) {
    case 'done': return 'done';
    case 'failed': return 'failed';
    case 'stopped': return 'stopped';
    default: return 'active';
  }
}

/** Blue while it works, amber while it waits on an answer, green done, red failed, grey stopped. */
export function StateDot({ tone }: { tone: GlyphTone }) {
  return (
    <span
      className={cn('absolute -bottom-px -right-px size-1.5 rounded-full ring-2 ring-background', DOT_BY_TONE[tone])}
    />
  );
}

/** "The agent will wake up when this exits": an eye on the ring's top corner. */
export function WatchBadge() {
  return (
    <span
      aria-hidden
      data-glyph-watch
      className="absolute -right-1 -top-1 grid size-3 place-items-center rounded-full bg-background text-primary ring-1 ring-border/70"
    >
      <Eye className="size-2" strokeWidth={2.5} />
    </span>
  );
}

const RING_CLASS = 'relative inline-flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-border/60';

export function TerminalGlyph({
  state = 'running',
  watched = false,
  className,
}: {
  state?: TerminalState;
  watched?: boolean;
  className?: string;
}) {
  return (
    <span aria-hidden data-terminal-glyph className={cn(RING_CLASS, 'bg-foreground/[0.07]', className)}>
      <SquareTerminal className="size-3 text-muted-foreground" strokeWidth={1.75} />
      <StateDot tone={terminalTone(state)} />
      {watched && <WatchBadge />}
    </span>
  );
}

/** A watch with nothing of its own to show (its task's record is gone). */
export function WatchGlyph({ className }: { className?: string }) {
  return (
    <span aria-hidden data-watch-glyph className={cn(RING_CLASS, 'bg-primary/10', className)}>
      <Eye className="size-3 text-primary" strokeWidth={1.75} />
      <StateDot tone="active" />
    </span>
  );
}
