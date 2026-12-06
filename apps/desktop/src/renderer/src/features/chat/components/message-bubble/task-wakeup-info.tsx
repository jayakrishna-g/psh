import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlarmClock, Bot, ChevronRight, SquareTerminal } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { Marker } from '@/ui/marker';
import { cn } from '@/lib/utils';
import type { RuntimeEventMetadata, RuntimeTaskReference } from 'cairnly-runtime-bindings/types';

type WakeupSource = { task: RuntimeTaskReference; reasons: string[] };

function groupSources(event: RuntimeEventMetadata): WakeupSource[] {
  const grouped = new Map<string, WakeupSource>();
  for (const task of event.tasks ?? []) {
    const key = JSON.stringify([task.kind, task.task_id, task.label]);
    const group = grouped.get(key) ?? { task, reasons: [] };
    if (!group.reasons.includes(task.summary)) group.reasons.push(task.summary);
    grouped.set(key, group);
  }
  return [...grouped.values()];
}

/**
 * The line an automatic continuation starts on: what woke the agent, as a
 * row of its own between two hairlines. It names the first source and counts
 * the rest; opening it lists every source in place, each with its kind's
 * icon, what it was, and why it woke the agent.
 */
export function TaskWakeup({ event, updates, label, ariaLabel }: {
  event: RuntimeEventMetadata;
  updates?: readonly string[];
  /** "Woke up automatically". */
  label: string;
  ariaLabel?: string;
}) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const sources = useMemo(() => groupSources(event), [event]);
  const first = sources[0]?.task.label;
  const extra = sources.length - 1;
  const notes = updates?.length ? updates : [event.summary];

  return (
    <Collapsible open={open} onOpenChange={setOpen} data-task-wakeup-block>
      <Marker role="status" data-task-wakeup aria-label={ariaLabel} variant="separator" className="py-2">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              data-task-wakeup-info
              title={t('task_monitor_wakeup_details')}
              aria-label={t('task_monitor_wakeup_details')}
              className={cn(
                'group/wake -mx-1 flex min-w-0 max-w-[85%] items-center gap-1.5 rounded-md px-1.5 py-0.5 text-sm text-muted-foreground',
                'outline-hidden transition-colors hover:bg-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring',
              )}
            />
          }
        >
          <AlarmClock aria-hidden className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="shrink-0">{label}</span>
          {first && (
            <span className="min-w-0 truncate text-muted-foreground/70" title={first}>
              · {first}{extra > 0 ? ` +${extra}` : ''}
            </span>
          )}
          <ChevronRight
            aria-hidden
            className="size-3.5 shrink-0 opacity-40 transition-[opacity,transform] duration-200 group-hover/wake:opacity-100 group-data-panel-open/wake:rotate-90 group-data-panel-open/wake:opacity-100"
          />
        </CollapsibleTrigger>
      </Marker>
      <CollapsibleContent>
        <div
          data-task-wakeup-details
          aria-label={t('task_monitor_wakeup_details')}
          className="mx-auto mb-2 flex max-w-xl flex-col gap-2.5 rounded-xl bg-muted/30 px-3 py-2.5 text-xs"
        >
          {sources.length > 0 ? sources.map(({ task, reasons }) => (
            <div
              key={JSON.stringify([task.kind, task.task_id, task.label])}
              data-task-wakeup-source={task.task_id}
              className="flex min-w-0 gap-2.5"
            >
              <span className="mt-0.5 shrink-0 text-muted-foreground" title={t(task.kind === 'shell' ? 'task_monitor_shell' : 'task_monitor_subagent')}>
                {task.kind === 'shell'
                  ? <SquareTerminal aria-hidden className="size-3.5" strokeWidth={1.5} />
                  : <Bot aria-hidden className="size-3.5" strokeWidth={1.5} />}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <p className="wrap-break-word font-medium text-foreground/85 wrap-anywhere">{task.label}</p>
                {reasons.map((reason) => (
                  <p key={reason} className="wrap-break-word text-muted-foreground wrap-anywhere">{reason}</p>
                ))}
                <code className="break-all font-mono text-muted-foreground/60">{task.task_id}</code>
              </div>
            </div>
          )) : notes.map((summary, index) => (
            <p key={index} className="wrap-break-word text-muted-foreground">{summary}</p>
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
