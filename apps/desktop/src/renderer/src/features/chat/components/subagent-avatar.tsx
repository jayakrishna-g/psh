import { cn } from '@/lib/utils';
import type { AgentState } from '@/features/chat/lib/subagent-view';
import { agentTone, StateDot, WatchBadge } from './task-glyphs';

/** A small stable hash of the seed: the same subagent always draws the same face. */
function hashSeed(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * A subagent's own face. Every subagent runs on the one provider, so the
 * provider's mark would be the same on all of them; this draws a symmetric
 * 5x5 identicon from the task id (Gravatar's idea, with no network), in a hue
 * of its own. A corner dot says how it is doing: blue while it works, amber
 * while it waits on an answer, green when done, red when it failed, grey when
 * it stopped.
 */
export function SubagentAvatar({
  seed,
  state = 'working',
  watched = false,
  className,
}: {
  seed: string;
  state?: AgentState;
  /** The agent is waiting on this subagent: an eye on the top corner. */
  watched?: boolean;
  className?: string;
}) {
  const hash = hashSeed(seed);
  const hue = hash % 360;
  const cells: Array<[number, number]> = [];
  // Fifteen bits fill the left three columns; the right two mirror them.
  for (let bit = 0; bit < 15; bit += 1) {
    if (((hash >> bit) & 1) === 0) continue;
    const row = bit % 5;
    const col = Math.floor(bit / 5);
    cells.push([col, row]);
    if (col < 2) cells.push([4 - col, row]);
  }
  return (
    <span
      aria-hidden
      data-subagent-avatar
      className={cn('relative inline-flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-border/60', className)}
      style={{ background: `hsl(${hue} 45% 50% / 0.14)` }}
    >
      <svg viewBox="0 0 5 5" className="size-3" shapeRendering="crispEdges" fill={`hsl(${hue} 55% 48%)`}>
        {cells.map(([x, y]) => <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" />)}
      </svg>
      <StateDot tone={agentTone(state)} />
      {watched && <WatchBadge />}
    </span>
  );
}
