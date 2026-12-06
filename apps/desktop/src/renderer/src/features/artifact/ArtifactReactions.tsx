/**
 * How people reacted to a public artifact: likes and dislikes (buttons for
 * everyone but its owner, who sees the counts) and how many copied it.
 */

import { useTranslation } from 'react-i18next';
import { GitForkIcon, ThumbsDownIcon, ThumbsUpIcon } from 'lucide-react';
import type { ArtifactVote } from 'cairnly-runtime-bindings/types';

import { cn } from '@/lib/utils';

type ArtifactReactionsProps = {
  likes?: number;
  dislikes?: number;
  forks?: number;
  myVote?: ArtifactVote;
  /** False for the owner's own artifact and while a vote is on its way. */
  canVote: boolean;
  onVote: (value: 1 | -1) => void;
  className?: string;
};

function Count({ value }: { value: number | undefined }) {
  return <span className="min-w-3 tabular-nums">{value ?? 0}</span>;
}

export function ArtifactReactions({ likes, dislikes, forks, myVote = 0, canVote, onVote, className }: ArtifactReactionsProps) {
  const { t } = useTranslation('chat');
  const vote = (value: 1 | -1, label: string, count: number | undefined, Icon: typeof ThumbsUpIcon) => (
    <button
      type="button"
      disabled={!canVote}
      aria-pressed={myVote === value}
      aria-label={label}
      title={label}
      onClick={() => onVote(value)}
      className={cn(
        'inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors',
        'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
        canVote ? 'hover:bg-hover hover:text-foreground' : 'cursor-default',
        myVote === value && 'bg-hover font-medium text-foreground',
      )}
    >
      <Icon className="size-3.5" aria-hidden />
      <Count value={count} />
    </button>
  );
  return (
    <span className={cn('inline-flex items-center gap-0.5', className)} role="group" aria-label={t('artifact_reactions')}>
      {vote(1, t('artifact_like'), likes, ThumbsUpIcon)}
      {vote(-1, t('artifact_dislike'), dislikes, ThumbsDownIcon)}
      <span
        className="inline-flex h-6 items-center gap-1 px-1.5 text-xs text-muted-foreground"
        title={t('artifact_copies', { count: forks ?? 0 })}
      >
        <GitForkIcon className="size-3.5" aria-hidden />
        <Count value={forks} />
        <span className="sr-only">{t('artifact_copies', { count: forks ?? 0 })}</span>
      </span>
    </span>
  );
}
