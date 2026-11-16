/**
 * ScheduledTaskDetail — right-panel detail view for a selected task.
 *
 * Shows the task's configuration (instructions, workspace, schedule,
 * delivery), stats, and run history. Every run is a chat, so history rows
 * deep-link to their chats instead of carrying output payloads.
 *
 * Not always a chat in the task's workspace, though: a task with a worktree
 * runs in a checkout of its own, and its chats are made there. Opening one
 * has to adopt that checkout as a project of this Space first, or the dock
 * does not own the route and the link opens nothing — so the page owns that
 * and hands it down as `onOpenRunChat`. This module stays importable without
 * a DOM, which `scheduled-task-chat-mode-panel.test.mts` relies on to render
 * pieces of it directly; reaching for the Space providers here would run
 * their module-level `window` access on import and break that.
 */

import { useState, type ComponentProps, type ReactNode } from 'react';

import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  Loader2,
  MinusCircle,
  MessageSquare,
  CirclePause,
  CirclePlay,
  Pencil,
  Play,
  Trash2,
  X,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { StatusBadge } from './StatusBadge';
import { Skeleton } from '@/ui/skeleton';
import { ScrollArea } from '@/ui/scroll-area';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { InlineError } from '@/ui/empty-state';
import {
  useTaskRuns,
  useDeleteTask,
  usePauseTask,
  useResumeTask,
  useRunTask,
} from '../use-scheduled-tasks';
import { scheduleSummary, relTime, nextRunLabel} from '../lib/schedule';
import {
  TASK_POSTURES,
  chatModeLabel,
  chatModeOf,
  postureOf,
  type ChatMode,
  type RunLogEntry,
  type ScheduledTask,
  type ScheduledTaskRun,
} from '../types';
import { cn } from '@/lib/utils';

function runDuration(run: ScheduledTaskRun): string {
  if (!run.finished_at) return '—';
  const start = Date.parse(run.started_at);
  const end = Date.parse(run.finished_at);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '—';
  const ms = end - start;
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 90) return `${s.toFixed(1)}s`;
  return `${Math.round(s / 60)}m`;
}

/** The machine-readable half of a log entry, rendered after the sentence.
 *  This is the difference between "Connection error." and knowing the
 *  request never left the machine. */
function runLogCause(entry: RunLogEntry): string | null {
  const parts: string[] = [];
  if (entry.reason) parts.push(entry.reason);
  if (entry.status_code) parts.push(`HTTP ${entry.status_code}`);
  // The retry sentence already reads "retrying 3/7", so repeating the ratio
  // here is noise. Only add it when the message does not carry it.
  const ratio = entry.max_retries ? `${entry.attempt}/${entry.max_retries}` : null;
  if (entry.attempt && !(ratio && entry.message.includes(ratio))) {
    parts.push(`attempt ${ratio ?? entry.attempt}`);
  }
  if (entry.wait_seconds) parts.push(`waited ${entry.wait_seconds}s`);
  if (entry.exhausted) parts.push('budget exhausted');
  return parts.length ? `(${parts.join(' · ')})` : null;
}

/** What `GET /tasks/{id}/runs` returns in one page. A full page means the
 *  task has at least this many runs, and probably more. */
const RUN_HISTORY_PAGE_SIZE = 50;

const OUTCOME_LABELS: Record<ScheduledTaskRun['outcome'], string> = {
  running: 'running',
  success: 'success',
  error: 'failed',
  skipped_missed: 'missed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
};

const OUTCOME_ICONS: Record<ScheduledTaskRun['outcome'], LucideIcon> = {
  running: Loader2,
  success: CheckCircle2,
  error: XCircle,
  skipped_missed: MinusCircle,
  cancelled: MinusCircle,
  interrupted: AlertTriangle,
};

const OUTCOME_TONES: Record<ScheduledTaskRun['outcome'], string> = {
  running: 'text-info',
  success: 'text-success',
  error: 'text-destructive',
  skipped_missed: 'text-muted-foreground',
  cancelled: 'text-muted-foreground',
  interrupted: 'text-warning',
};

function RunRow({
  run,
  onOpenChat,
  opening,
}: {
  run: ScheduledTaskRun;
  /** null when the run's workspace is unavailable — no chat to open. Takes
   *  the whole run, not its chat id: the chat of a worktree task's run is in
   *  the checkout, so opening it needs the run's own workspace too. */
  onOpenChat: ((run: ScheduledTaskRun) => void) | null;
  /** Opening this one is waiting on its checkout becoming a project here. */
  opening?: boolean;
}) {
  const OutcomeIcon = OUTCOME_ICONS[run.outcome];
  return (
    // A flat row, divided from the next by the list's hairline: a run is one
    // line you read across, and only what went wrong earns a second.
    <div className="group py-2">
      <div className="flex items-center gap-2 text-xs">
        <OutcomeIcon
          className={cn(
            'size-3.5 shrink-0',
            run.outcome === 'running' && 'animate-spin',
            OUTCOME_TONES[run.outcome],
          )}
          aria-hidden
        />
        <span className={cn('shrink-0 font-medium', OUTCOME_TONES[run.outcome])}>
          {OUTCOME_LABELS[run.outcome]}
        </span>
        <span className="truncate text-muted-foreground">
          {relTime(run.started_at)} · {runDuration(run)}
        </span>
        <span className="flex-1" />
        {run.chat_id && onOpenChat && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 gap-1 px-1.5 text-2xs text-muted-foreground hover:text-foreground"
            title="Open this run's chat"
            disabled={opening}
            onClick={() => { void onOpenChat(run); }}
          >
            {opening
              ? <Loader2 className="size-3 animate-spin" />
              : <MessageSquare className="size-3" />}
            Open chat
          </Button>
        )}
      </div>

      <div className="pl-5.5">
      {run.outcome === 'running'
        && (run.detail ?? []).some((e) => e.kind === 'input_required')
        && !(run.detail ?? []).some((e) => e.kind === 'finished') && (
        <p className="mt-1 text-xs font-medium text-warning">
          Waiting for your input — open the chat to respond.
        </p>
      )}
      {run.outcome === 'interrupted' && (
        // What happened is on the error line below; this adds only the part
        // that line cannot say — that the run is not held against the task.
        <p className="mt-1 text-xs text-warning">
          Not counted against the task&rsquo;s failure budget.
        </p>
      )}
      {run.outcome === 'skipped_missed' && !run.error && (
        <p className="mt-1 text-xs text-muted-foreground">
          Missed — the machine was off or the previous run was still going.
        </p>
      )}
      {run.error && (
        <p
          className={cn(
            'mt-1 break-words text-xs',
            run.outcome === 'skipped_missed' && 'text-muted-foreground',
            run.outcome === 'interrupted' && 'text-warning',
            run.outcome !== 'skipped_missed'
              && run.outcome !== 'interrupted'
              && 'text-destructive',
          )}
        >
          {run.error}
        </p>
      )}
      {(run.detail?.length ?? 0) > 0 && (
        <details className="group/log mt-1">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-2xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight className="size-3 transition-transform group-open/log:rotate-90" aria-hidden />
            Log ({run.detail!.length})
          </summary>
          <ul className="mt-1 space-y-0.5 border-l border-border/70 pl-2.5">
            {run.detail!.map((entry, index) => (
              <li
                key={index}
                className={cn(
                  'flex gap-2 text-2xs leading-4',
                  entry.kind === 'error'
                    ? 'text-destructive'
                    : entry.kind === 'input_required' || entry.kind === 'interrupted'
                      ? 'text-warning'
                      : 'text-muted-foreground',
                )}
              >
                <span className="shrink-0 tabular-nums">
                  {new Date(entry.at).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })}
                </span>
                <span className="min-w-0 break-words">
                  {entry.message}
                  {runLogCause(entry) && (
                    <span className="ml-1 opacity-70">{runLogCause(entry)}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      </div>
    </div>
  );
}

// ─── Detail panel ─────────────────────────────────────────────────────────────

interface ScheduledTaskDetailProps {
  task: ScheduledTask;
  runtimeUrl: string;
  workspaceLabel: string | null;
  /** False when the task's workspace is gone from this machine — its chats
   *  cannot be opened, so chat links are replaced with an explanation. */
  unavailableReason: string | null;
  onClose: () => void;
  /** Opens the task form — as "Schedule again" for a finished task, as a
   *  plain edit otherwise. */
  onEdit: () => void;
  /** Opens one run's chat. Owned by the page because a worktree run's chat is
   *  in a checkout this Space may have to adopt first. */
  onOpenRunChat: (run: ScheduledTaskRun) => void;
  /** The run whose chat is being opened, while its checkout is adopted. */
  openingRunId: string | null;
}

export function ScheduledTaskDetail({
  task,
  runtimeUrl,
  workspaceLabel,
  unavailableReason,
  onClose,
  onEdit,
  onOpenRunChat,
  openingRunId,
}: ScheduledTaskDetailProps) {
  const runsQuery = useTaskRuns(runtimeUrl, task.id);
  const runs = runsQuery.data ?? [];

  const runNow = useRunTask(runtimeUrl);
  const pause = usePauseTask(runtimeUrl);
  const resume = useResumeTask(runtimeUrl);
  const deleteTask = useDeleteTask(runtimeUrl);
  const { confirm, confirmDialog } = useConfirmDialog();

  const handleDelete = async () => {
    // A ref, not state: `confirm` snapshots its options, so the checkbox
    // reports its value here rather than being driven from this component.
    const alsoDeleteChats = { current: false };
    // The run history is one page deep, but the sweep walks far more than
    // that. Counting what is on screen would understate what gets deleted --
    // the wrong direction to be wrong in on a destructive confirm -- so once
    // the page is full the label stops promising a number.
    const chatCount = new Set(runs.map((run) => run.chat_id).filter(Boolean)).size;
    const moreThanShown = runs.length >= RUN_HISTORY_PAGE_SIZE;
    // Deleting mid-run detaches a chat that is still being written from the
    // task that owns it, so the prompt says so rather than reading the same
    // as deleting an idle schedule.
    const running = runs.some((run) => run.outcome === 'running');
    const confirmed = await confirm({
      title: running
        ? 'Delete this task while a run is in progress?'
        : 'Delete this scheduled task?',
      description: running
        ? 'A run is still going. It keeps running to completion, but its chat is left with no task to trace it back to. The schedule is removed permanently.'
        : 'The schedule is removed permanently.',
      confirmLabel: 'Delete',
      variant: 'destructive',
      // Off by default: those chats are a record of work that outlives the
      // schedule, and a destructive default is the wrong way round.
      checkbox: chatCount
        ? {
            label: moreThanShown
              ? 'Also delete every chat this task created'
              : `Also delete the ${chatCount} ${chatCount === 1 ? 'chat' : 'chats'} this task created`,
            onChange: (checked) => {
              alsoDeleteChats.current = checked;
            },
          }
        : undefined,
    });
    if (confirmed) {
      setActionError(null);
      deleteTask.mutate(
        { taskId: task.id, deleteChats: alsoDeleteChats.current },
        { onSuccess: onClose, onError: onActionError },
      );
    }
  };

  const paused = task.status === 'paused' || task.status === 'failed';

  // Every action here is a fire-and-forget mutation, so a failure used to look
  // exactly like a success: the spinner stopped and nothing else changed. One
  // slot is enough -- the buttons are mutually exclusive in practice, and the
  // newest failure is the one worth reading.
  const [actionError, setActionError] = useState<string | null>(null);
  const onActionError = (err: unknown) => {
    const status = (err as Error & { status?: number }).status;
    setActionError(
      status === 404
        ? 'Scheduling is not available in this runtime version yet — update the runtime and try again.'
        : err instanceof Error
          ? err.message
          : 'That action failed.',
    );
  };
  /** Clear a stale failure before trying again, so the banner always refers
   *  to the attempt the user just made. */
  const runAction = <T,>(
    mutate: (arg: T, opts: { onError: (e: unknown) => void }) => void,
    arg: T,
  ) => {
    setActionError(null);
    mutate(arg, { onError: onActionError });
  };

  // A paused or finished task keeps whatever next_run_at it had; nothing is
  // coming, so the card must not read as though something is.
  const nextRun =
    task.status === 'active'
      ? nextRunLabel(task.next_run_at)
      : { text: task.status === 'completed' ? 'Finished' : 'Paused', overdue: false };
  const createdLabel = task.created_at
    ? `since ${new Date(task.created_at).toLocaleDateString([], { day: 'numeric', month: 'short' })}`
    : 'since it was created';

  const posture = TASK_POSTURES.find((m) => m.value === postureOf(task))?.label ?? 'Project default';
  const delivery = task.notify_desktop ? 'Desktop' : 'Silent';

  return (
    <div className="flex h-full flex-col">
      {confirmDialog}

      {/* Header: what this task is, with everything you can do to it on the
          same line, the way a chat's header carries its own controls. */}
      <div className="mx-auto w-full max-w-[760px] px-6 pt-4 pb-4">
        <div className="flex items-start gap-3">
          <h2 className="min-w-0 flex-1 truncate pt-0.5 text-base font-semibold leading-snug tracking-tight text-foreground">
            {task.title || 'Untitled task'}
          </h2>
          <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2"
              // Running needs the workspace the chat is created in.
              disabled={runNow.isPending || Boolean(unavailableReason)}
              title={
                !unavailableReason
                  ? 'Run once now, without affecting the schedule'
                  : 'This task’s project is no longer on this computer'
              }
              onClick={() => runAction(runNow.mutate, task.id)}
            >
              {runNow.isPending ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Play className="size-3.5" />
              )}
              Run now
            </Button>
            {task.status === 'completed' ? (
              // A finished one-time task has nothing to pause; offer turning
              // it into a recurring schedule instead.
              <Button variant="ghost" size="sm" className="h-7 gap-1 px-2" onClick={onEdit}>
                <CalendarClock className="size-3.5" />
                Schedule again
              </Button>
            ) : (
              <>
                <IconAction
                  label={paused ? 'Resume task' : 'Pause task'}
                  // Resuming into a missing workspace would just fail on every
                  // run; pausing stays available so a task can always be stopped.
                  disabled={
                    pause.isPending || resume.isPending || (paused && Boolean(unavailableReason))
                  }
                  title={
                    paused && Boolean(unavailableReason)
                      ? 'Cannot resume — this task’s project is no longer on this computer'
                      : undefined
                  }
                  onClick={() =>
                    paused
                      ? runAction(resume.mutate, task.id)
                      : runAction(pause.mutate, task.id)
                  }
                >
                  {paused ? <CirclePlay className="size-3.5" /> : <CirclePause className="size-3.5" />}
                </IconAction>
                <IconAction label="Edit" onClick={onEdit}>
                  <Pencil className="size-3.5" />
                </IconAction>
              </>
            )}
            <IconAction
              label="Delete"
              className="hover:text-destructive"
              disabled={deleteTask.isPending}
              onClick={() => void handleDelete()}
            >
              <Trash2 className="size-3.5" />
            </IconAction>
            <span className="mx-1 h-4 w-px bg-border" aria-hidden />
            <IconAction label="Close" onClick={onClose}>
              <X className="size-3.5" />
            </IconAction>
          </div>
        </div>
        {/* One line of state under the title, so the facts below can be
            about the setup rather than repeat it. */}
        <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <StatusBadge status={task.status} awaitingInput={task.awaiting_input} />
          <span className="truncate">{workspaceLabel ?? 'Unknown project'}</span>
          <span aria-hidden>·</span>
          <span className="truncate" title={task.timezone ?? undefined}>{scheduleSummary(task)}</span>
        </div>
      </div>

      {actionError && (
        <InlineError className="mx-auto mb-2 w-[calc(100%-3rem)] max-w-[712px] rounded-md" message={actionError} />
      )}

      {unavailableReason && (
        /* The runtime's wording, not ours: it is the side that refuses the
           run, and it knows which of the several reasons applies. */
        <div className="mx-auto mb-2 w-[calc(100%-3rem)] max-w-[712px] rounded-md bg-warning/10 px-3 py-2 text-xs text-warning">
          {unavailableReason}
        </div>
      )}

      {task.status === 'failed' && (
        <div className="mx-auto mb-2 w-[calc(100%-3rem)] max-w-[712px] rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          Paused automatically after {task.consecutive_failures} consecutive
          failures. Fix the instructions or workspace, then resume.
        </div>
      )}

      <ScrollArea className="flex-1 border-t border-border/60">
        <div className="mx-auto max-w-[760px] space-y-6 px-6 py-4">
          {task.prompt && (
            <section>
              <SectionHeading>Instructions</SectionHeading>
              <p className="whitespace-pre-wrap break-words text-sm text-foreground/80">
                {task.prompt}
              </p>
            </section>
          )}

          {/* Everything the task was configured with, label beside value, so
              the eye runs down one edge instead of across the panel. */}
          <section>
            <SectionHeading>Details</SectionHeading>
            <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
              <Fact label="Next run">
                <span className={cn('tabular-nums', nextRun.overdue && 'text-warning')}>
                  {nextRun.text}
                </span>
                <span className="text-muted-foreground">
                  {' · '}
                  {task.last_run_at ? `last ran ${relTime(task.last_run_at)}` : 'never run'}
                </span>
              </Fact>
              <Fact label="Runs">
                <span className="tabular-nums">{task.execution_count}</span>
                <span className="text-muted-foreground"> · {createdLabel}</span>
              </Fact>
              {task.timezone && <Fact label="Time zone">{task.timezone}</Fact>}
              <Fact label="Model">{task.llm_id ?? 'Project default'}</Fact>
              <Fact label="Approvals">
                {posture}
                {/* A scheduled run cannot answer an approval prompt, so this
                    combination is worth calling out rather than burying. */}
                {postureOf(task) === 'edit' && (
                  <span className="block text-xs text-warning">
                    Runs pause until you approve each edit or command.
                  </span>
                )}
              </Fact>
              <Fact label="Delivery">{delivery}</Fact>
              {/* Where the work happens. A run writes into this folder, so it
                  matters more than most facts here — and once the checkout
                  exists, naming it is what lets someone go and look. */}
              <Fact label="Works in">
                {task.worktree_enabled ? (
                  <>
                    {task.worktree_workspace_id
                      ? `Worktree on ${task.worktree_branch ?? 'its own branch'}`
                      : 'A worktree of its own — made on the first run'}
                    <span className="block text-xs text-muted-foreground">
                      The project folder is left untouched; remove the checkout
                      from Settings → Storage.
                    </span>
                  </>
                ) : (
                  <>
                    Project folder
                    <span className="block text-xs text-warning">
                      Anything a run changes is in your working copy.
                    </span>
                  </>
                )}
              </Fact>
              {/* Where its runs work. Always shown, not only when it is not
                  the default: the panel is where you check what a task will
                  actually do, and "which chat does this write to" is part of
                  that answer. */}
              <RunChatFact mode={chatModeOf(task)} />
              {/* Not folded into a banner: a task can be failing without having
                  been given up on yet, and that is the moment to notice. */}
              {task.consecutive_failures > 0 && task.status !== 'failed' && (
                <Fact label="Failures">
                  <span className="text-destructive">{task.consecutive_failures} in a row</span>
                </Fact>
              )}
              {task.last_error && (
                <Fact label="Last error">
                  <span className="break-words text-xs text-destructive">{task.last_error}</span>
                </Fact>
              )}
            </dl>
          </section>

          {/* Run history */}
          <section>
            <SectionHeading>Recent runs</SectionHeading>
            {runsQuery.isLoading ? (
              <div className="space-y-2">
                {Array.from({ length: 2 }).map((_, i) => (
                  <Skeleton key={i} className="h-6 w-full rounded-md" />
                ))}
              </div>
            ) : runsQuery.isError ? (
              <p className="text-xs text-destructive">
                Failed to load run history
              </p>
            ) : runs.length === 0 ? (
              <p className="text-xs text-muted-foreground">No runs yet</p>
            ) : (
              <div className="divide-y divide-border/60">
                {runs.map((run) => (
                  <RunRow
                    key={run.id}
                    run={run}
                    onOpenChat={!unavailableReason ? onOpenRunChat : null}
                    opening={openingRunId === run.id}
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}

function SectionHeading({ children }: { children: ReactNode }) {
  return <h3 className="mb-2 text-xs font-medium text-muted-foreground">{children}</h3>;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

/**
 * Where a task's runs work, and what that means in practice.
 *
 * Split out of the panel so it can be rendered and read on its own. It is the
 * one part of a task's settings whose consequence is not obvious from its
 * name: "Same chat" quietly means "a run skips while I am typing there", and
 * "Branch" means "each run reads the last one and changes nothing".
 */
export function RunChatFact({ mode }: { mode: ChatMode }) {
  return (
    <Fact label="Runs in">
      {chatModeLabel(mode)}
      {mode === 'same' && (
        <span className="block text-xs text-muted-foreground">
          One chat, appended to on every run. A run skips its turn while you are
          typing there.
        </span>
      )}
      {mode === 'branch' && (
        <span className="block text-xs text-muted-foreground">
          A copy of the previous run&apos;s chat, so each run sees the last one
          and leaves it unchanged.
        </span>
      )}
      {mode === 'new' && (
        <span className="block text-xs text-muted-foreground">
          A fresh chat per run, so each run starts from its instructions alone.
        </span>
      )}
    </Fact>
  );
}

/** A header action as an icon, named by its tooltip and its accessible name. */
function IconAction({
  label,
  title,
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, 'variant' | 'size'> & { label: string }) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn('size-7 hover:text-foreground', className)}
      aria-label={label}
      title={title ?? label}
      {...props}
    />
  );
}
