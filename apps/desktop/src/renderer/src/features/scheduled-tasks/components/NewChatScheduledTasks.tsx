/**
 * Scheduled tasks on the New chat page.
 *
 * Split by who acts next, the way the board is: what needs you is never
 * buried under what is merely upcoming. Both lists are capped, because this
 * page is a launcher and a section that grows with the task count pushes the
 * composer's own results off the screen.
 *
 * Scoped to the workspace being composed in, matching the "Needs attention"
 * section above it — two different scopes stacked on one page would be worse
 * than either.
 */

import { useMemo } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { MdOutlineSchedule } from 'react-icons/md';
import { cn } from '@/lib/utils';
import { useScheduledTasks } from '../use-scheduled-tasks';
import { attentionLabel, attentionReason, type AttentionReason } from '../lib/task-groups';
import { splitForLauncher } from '../lib/launcher-split';
import { nextRunLabel } from '../lib/schedule';
import type { StatusFilter } from '../lib/task-filter';

function Row({
  title,
  detail,
  tone,
  onClick,
}: {
  title: string;
  detail: string;
  tone: 'critical' | 'warning' | 'neutral';
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={cn(
        'flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        tone === 'neutral' && 'text-muted-foreground hover:text-foreground',
        tone !== 'neutral' && 'text-foreground',
      )}
    >
      <span
        className={cn(
          'h-4 w-[3px] shrink-0 rounded-full',
          tone === 'critical' && 'bg-destructive',
          tone === 'warning' && 'bg-warning',
          tone === 'neutral' && 'bg-border',
        )}
        aria-hidden
      />
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <span
        className={cn(
          'shrink-0 text-xs tabular-nums',
          tone === 'critical' && 'text-destructive',
          tone === 'warning' && 'text-warning',
          tone === 'neutral' && 'text-muted-foreground',
        )}
      >
        {detail}
      </span>
    </button>
  );
}

function GroupLabel({ children, tone }: { children: string; tone: 'critical' | 'neutral' }) {
  return (
    <div
      className={cn(
        'px-2 pb-1 pt-0.5 text-2xs uppercase tracking-wider',
        tone === 'critical' ? 'text-destructive' : 'text-muted-foreground/70',
      )}
    >
      {children}
    </div>
  );
}

export function NewChatScheduledTasks({
  workspaceId,
  runtimeUrl,
  enabled,
  embedded = false,
}: {
  workspaceId: string | null;
  runtimeUrl: string | null;
  enabled: boolean;
  /** Rendered as the lower section of the shared home card:
   *  header inside, no panel of its own. */
  embedded?: boolean;
}) {
  const navigate = useNavigate();
  const tasksQuery = useScheduledTasks(enabled && runtimeUrl ? runtimeUrl : '');

  const split = useMemo(() => {
    const all = tasksQuery.data ?? [];
    const mine = workspaceId ? all.filter((t) => t.workspace_id === workspaceId) : [];
    // Availability comes from the runtime now, so this list says the same
    // thing about a missing folder as the page does. It used to pass a
    // hardcoded "available", on the reasoning that you must be composing in
    // the workspace -- true of the workspace, not of the folder underneath it.
    return splitForLauncher(mine, attentionReason);
  }, [tasksQuery.data, workspaceId]);

  const open = (status?: StatusFilter) =>
    void navigate({ to: '/scheduled-tasks', search: status ? { status } : {} });

  // Nothing scheduled here, so nothing to say — the same silence "Needs
  // attention" keeps. The sidebar entry is where the feature is discovered.
  if (split.counted === 0) return null;

  const toneFor = (reason: AttentionReason): 'critical' | 'warning' =>
    reason === 'failing' || reason === 'auto_paused' ? 'critical' : 'warning';

  return (
    <section
      data-home-section="scheduled"
      className={embedded ? 'w-full px-1.5 pb-1.5' : 'mx-auto mt-8 w-full max-w-2xl'}
      aria-label="Scheduled tasks"
    >
      <div
        className={cn(
          'flex items-center gap-1.5 text-xs text-muted-foreground',
          embedded ? 'px-2 pb-1 pt-2.5' : 'mb-1.5 px-1',
        )}
      >
        <MdOutlineSchedule className="size-3.5" style={{ strokeWidth: 0 }} aria-hidden />
        <h2 className="font-medium text-foreground">Scheduled</h2>
        <span className="tabular-nums">· {split.counted}</span>
        <button
          type="button"
          onClick={() => open()}
          className="ml-auto rounded-xs text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          View all →
        </button>
      </div>

      {/* The same panel the composer above uses — border, radius and soft
          shadow — so the section reads as part of the page rather than as
          text that happens to be under it. */}
      <div
        className={cn(
          'flex flex-col',
          !embedded &&
            'overflow-hidden rounded-[var(--radius)] border border-border/50 bg-background p-1.5 shadow-[0_2px_12px_hsl(0_0%_0%/0.04),0_1px_3px_hsl(0_0%_0%/0.03)] dark:shadow-[0_6px_20px_-4px_hsl(0_0%_0%/0.28),0_2px_4px_hsl(0_0%_0%/0.25),inset_0_1px_0_hsl(0_0%_100%/0.03)]',
        )}
      >
      {split.attention.length > 0 && (
        <>
          <GroupLabel tone="critical">{`Needs you · ${split.attention.length}`}</GroupLabel>
          <div className="mb-1.5 flex flex-col gap-0.5">
            {split.attention.map((task) => {
              const reason = attentionReason(task)!;
              return (
                <Row
                  key={task.id}
                  title={task.title || 'Untitled task'}
                  detail={attentionLabel(reason, task)}
                  tone={toneFor(reason)}
                  onClick={() => open('attention')}
                />
              );
            })}
          </div>
        </>
      )}

      {split.upcoming.length > 0 && (
        <>
          <GroupLabel tone="neutral">Next up</GroupLabel>
          <div className="flex flex-col gap-0.5">
            {split.upcoming.map((task) => (
              <Row
                key={task.id}
                title={task.title || 'Untitled task'}
                detail={nextRunLabel(task.next_run_at).text}
                tone="neutral"
                onClick={() => open('active')}
              />
            ))}
          </div>
        </>
      )}

      {/* Every live task is paused or finished: worth saying, since an empty
          section here would read as the page having failed to load. */}
      {split.attention.length === 0 && split.upcoming.length === 0 && (
        <p className="px-2 py-1 text-sm text-muted-foreground">
          Nothing coming up — {split.counted === 1 ? 'the task here is' : 'every task here is'}{' '}
          paused.
        </p>
      )}

      {split.hidden > 0 && (
        <button
          type="button"
          onClick={() => open()}
          className="mt-1 self-start rounded-xs px-2 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          + {split.hidden} more →
        </button>
      )}
      </div>
    </section>
  );
}
