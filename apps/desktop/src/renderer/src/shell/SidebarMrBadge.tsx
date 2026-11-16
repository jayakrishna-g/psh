import {
  GitMergeIcon,
  GitPullRequestArrowIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { MrState } from './mr-state';


/**
 * T3 Code's pull request badge (ThreadPullRequestBadgeControl and its
 * PULL_REQUEST_STATE_PRESENTATION): the state's glyph in the state's colour,
 * then the number in the row's muted label colour.
 */
const PRESENTATION: Record<MrState, { Icon: LucideIcon; tone: string }> = {
  open: { Icon: GitPullRequestArrowIcon, tone: 'text-success-foreground' },
  draft: { Icon: GitPullRequestDraftIcon, tone: 'text-sidebar-muted-foreground' },
  // T3's violet, as the theme's own: the data violet keeps its hue in every theme.
  merged: { Icon: GitMergeIcon, tone: 'text-chart-4' },
  closed: { Icon: GitPullRequestClosedIcon, tone: 'text-destructive-foreground' },
  // No state claimed: the glyph in the row's muted colour.
  linked: { Icon: GitPullRequestArrowIcon, tone: 'text-sidebar-muted-foreground' },
};

export function MrBadge({
  iid,
  state,
  title,
  label,
}: {
  iid: number;
  state: MrState;
  title?: string;
  /** The badge in words for assistive tech ("MR !982, open"): the glyph's colour says the state only visually. */
  label: string;
}) {
  const { Icon, tone } = PRESENTATION[state];
  return (
    <span
      className="flex shrink-0 items-center gap-1 text-xs tabular-nums text-sidebar-muted-foreground"
      title={title ? `!${iid} ${title}` : `!${iid}`}
      data-chat-row-mr={state}
    >
      <Icon aria-hidden className={cn('size-3 shrink-0', tone)} />
      <span aria-hidden>{iid}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}
