import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import type { AgentCounts } from '@/features/chat/lib/subagent-view';

/**
 * "3 subagents · 2 working · 1 done": a fan-out in counts, as the transcript's
 * group header and the strip above the composer both say it. What is going on
 * comes first and shimmers; the ones that need a look are coloured.
 */
export function AgentCountsText({ counts, withTotal = false }: { counts: AgentCounts; withTotal?: boolean }) {
  const { t } = useTranslation('chat');
  const working = counts.starting + counts.working;
  const segments: Array<{ key: string; text: string; tone?: string; live?: boolean }> = [];
  if (withTotal) segments.push({ key: 'total', text: t('work_summary_subagents', { count: counts.total }), live: working > 0 });
  if (working > 0) segments.push({ key: 'working', text: t('subagent_count_working', { count: working }), live: true });
  if (counts.waiting > 0) segments.push({ key: 'waiting', text: t('subagent_count_waiting', { count: counts.waiting }), tone: 'text-warning' });
  if (counts.done > 0) segments.push({ key: 'done', text: t('subagent_count_done', { count: counts.done }) });
  if (counts.stopped > 0) segments.push({ key: 'stopped', text: t('subagent_count_stopped', { count: counts.stopped }) });
  if (counts.failed > 0) segments.push({ key: 'failed', text: t('subagent_count_failed', { count: counts.failed }), tone: 'text-destructive/85' });
  return (
    <span className="flex shrink-0 items-center gap-1.5" data-agent-counts>
      {segments.map((segment, index) => (
        <Fragment key={segment.key}>
          {index > 0 && <span aria-hidden className="text-muted-foreground/40">·</span>}
          <span className={cn(segment.tone, segment.live && 'shimmer')}>{segment.text}</span>
        </Fragment>
      ))}
    </span>
  );
}
