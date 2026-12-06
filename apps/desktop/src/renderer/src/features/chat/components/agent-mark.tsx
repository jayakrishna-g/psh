import { SquareTerminalIcon } from 'lucide-react';
import cairnlyMark from '@/assets/cairnly-mark.svg?url';
import { cn } from '@/lib/utils';

function masked(url: string) {
  const mask = `url("${url}") center / contain no-repeat`;
  return { mask, WebkitMask: mask };
}

/**
 * The mark of the agent a chat runs on, drawn in the text colour so it sits
 * with the composer's line icons in light and dark: Cairnly wears its own mark
 * (`cairnly-mark.svg`, the app icon's Z on transparency), an external agent
 * the ACP registry's monochrome SVG, and an agent without one a terminal.
 */
export function AgentMark({ harnessId, icon, className }: {
  harnessId: string;
  icon?: string | null;
  className?: string;
}) {
  const classes = cn('inline-block size-3.5 shrink-0 bg-current', className);
  if (harnessId === 'cairnly') {
    return <span aria-hidden data-agent-mark="cairnly" className={classes} style={masked(cairnlyMark)} />;
  }
  if (icon) {
    return <span aria-hidden data-agent-mark={harnessId} className={classes} style={masked(icon)} />;
  }
  return <SquareTerminalIcon aria-hidden data-agent-mark={harnessId} className={cn('size-3.5 shrink-0', className)} />;
}
