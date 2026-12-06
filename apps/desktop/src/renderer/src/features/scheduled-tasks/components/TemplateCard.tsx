/**
 * One template, as a card, plus the requirement check behind it.
 *
 * Both places that offer templates -- the catalogue page and the empty
 * Scheduled page -- show the same card, so it lives here rather than in
 * either of them. The requirement check is a hook for the same reason: it
 * asks GitLab and Harness once per page, not once per card.
 */
import { Clock, type LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

import {
  REQUIREMENT_FIX,
  REQUIREMENT_NEEDS,
  REQUIREMENT_WHY,
  type Template,
  type TemplateRequirement,
} from '../lib/templates';
import { scheduleSummary } from '../lib/schedule';
import type { ScheduledTask } from '../types';

export function TemplateCard({
  template,
  Icon,
  unmet,
  onUse,
}: {
  template: Template;
  Icon: LucideIcon;
  unmet: TemplateRequirement[];
  onUse: () => void;
}) {
  const needs = template.requires.map((req) => REQUIREMENT_NEEDS[req]).join(', ');
  return (
    <button
      type="button"
      onClick={onUse}
      className="group flex h-full w-full items-start gap-4 rounded-2xl border bg-card p-5 text-left transition-colors hover:bg-hover"
    >
      {/* The mark sits on the card, not in a chip of its own. A bordered
          square inside a bordered card is two frames around one icon, and at
          this size the icon can carry itself. */}
      <span
        className="mt-0.5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
        aria-hidden
      >
        <Icon className="size-6" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="block text-sm font-medium text-foreground">{template.title}</span>
        {/* Two lines, clamped: the summaries run to different lengths and a
            row of cards that do not share a height reads as misaligned. */}
        <span className="mt-1 line-clamp-2 block text-sm leading-5 text-muted-foreground">
          {template.summary}
        </span>
        <span className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <Clock className="size-3.5 shrink-0" aria-hidden />
            {scheduleSummary({
              schedule_type: 'cron',
              cron_expression: template.cron,
              interval_seconds: null,
              execute_at: null,
              timezone: null,
            } as ScheduledTask)}
          </span>
          {/* What it needs, always -- and what to do about it once we have
              asked and been told no. Silence about a requirement we cannot
              check would read as "nothing needed". The tooltip says what is
              actually being checked, because only Cairnly's own integration can
              be: a run that reaches the same place another way is fine. */}
          {needs && (
            <span
              className={cn(unmet.length > 0 && 'text-warning')}
              title={unmet.length > 0 ? unmet.map((r) => REQUIREMENT_WHY[r]).join('\n\n') : undefined}
            >
              {unmet.length > 0
                ? unmet.map((r) => REQUIREMENT_FIX[r]).join(' · ')
                : `Needs ${needs}`}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}
