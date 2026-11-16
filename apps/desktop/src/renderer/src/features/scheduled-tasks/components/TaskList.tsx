/**
 * The page's list: one row per task, grouped by what you can do about it.
 *
 * This replaces the table (and the tile column it turned into beside an open
 * task). A table fixes columns so they can be scanned, which was the right
 * answer while the page was a grid of six attributes — but of those six, only
 * "is it stuck" and "when does it next run" were ever read, and the sortable
 * headers answered questions nobody asks. The rest is detail, and detail has
 * a panel.
 *
 * So: a row is a title, one line of context, and the next run; the grouping
 * carries the state that four of those columns used to spell out. It is the
 * same shape as Activity on the New chat page, which is where
 * people meet their tasks first.
 */

import { useRef } from 'react';
import {
  AlertCircle,
  CalendarClock,
  Check,
  Clock,
  Copy,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pause,
  Play,
  Pencil,
  Trash2,
} from 'lucide-react';
import { useNavigate } from '@tanstack/react-router';

import { Button } from '@/ui/button';
import { Switch } from '@/ui/switch';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { cn } from '@/lib/utils';
import { notify } from '@/features/notifications/notification-toast';

import {
  useDeleteTask,
  usePauseTask,
  useResumeTask,
  useRunTask,
} from '../use-scheduled-tasks';
import { nextRunLabel, scheduleSummary } from '../lib/schedule';
import { attentionLabel, attentionReason } from '../lib/task-groups';
import { type TaskSection } from '../lib/task-sections';
import {
  DEFAULT_TASK_CHAT_MODE,
  chatModeLabel,
  chatModeOf,
  modeLabel,
} from '../types';
import type { ScheduledTask } from '../types';

export function TaskList({
  sections,
  runtimeUrl,
  projectLabelFor,
  selectedId,
  onSelect,
  onEdit,
  onDuplicate,
  compact,
}: {
  sections: TaskSection[];
  runtimeUrl: string;
  projectLabelFor: (task: ScheduledTask) => string | null;
  selectedId: string | null;
  onSelect: (taskId: string) => void;
  onEdit: (task: ScheduledTask) => void;
  onDuplicate: (task: ScheduledTask) => void;
  /** Beside an open task the list keeps only what a row is identified by. */
  compact?: boolean;
}) {
  return (
    <div className="flex flex-col gap-6">
      {sections.map((section) => (
        <section key={section.id} aria-label={section.label}>
          <div className="flex items-baseline gap-1.5 px-2.5 pb-1">
            <h2
              className={cn(
                'text-2xs font-medium uppercase tracking-wide',
                section.id === 'attention' ? 'text-warning' : 'text-muted-foreground',
              )}
            >
              {section.label}
            </h2>
            <span className="text-2xs tabular-nums text-muted-foreground">
              · {section.tasks.length}
            </span>
          </div>
          {/* Flat rows, the sidebar's shape: a list you read down one edge,
              not a grid of cards. */}
          <div className="flex flex-col gap-px">
            {section.tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                runtimeUrl={runtimeUrl}
                projectLabel={projectLabelFor(task)}
                projectAvailable={!task.workspace_unavailable_reason}
                selected={task.id === selectedId}
                onSelect={() => onSelect(task.id)}
                onEdit={() => onEdit(task)}
                onDuplicate={() => onDuplicate(task)}
                compact={compact}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function TaskRow({
  task,
  runtimeUrl,
  projectLabel,
  projectAvailable,
  selected,
  onSelect,
  onEdit,
  onDuplicate,
  compact,
}: {
  task: ScheduledTask;
  runtimeUrl: string;
  projectLabel: string | null;
  projectAvailable: boolean;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  compact?: boolean;
}) {
  const navigate = useNavigate();
  const pause = usePauseTask(runtimeUrl);
  const resume = useResumeTask(runtimeUrl);
  const runNow = useRunTask(runtimeUrl);
  const remove = useDeleteTask(runtimeUrl);
  const { confirm, confirmDialog } = useConfirmDialog();
  const alsoDeleteChats = useRef(false);

  // The same gap the detail panel closed for these exact three mutations: a
  // failed delete, run-now or pause looked identical to a success, because the
  // spinner stopped and nothing else changed. The list is the default surface
  // -- the page opens on it, and a manual task never has a panel open -- so it
  // is the one that needed it most. A toast rather than the panel's inline
  // slot: a row in a grid has nowhere to put one without shifting the list.
  const onActionError = (err: unknown) => {
    const status = (err as Error & { status?: number }).status;
    notify.danger(
      status === 404
        ? 'Scheduling is not available in this runtime version yet — update the runtime and try again.'
        : err instanceof Error
          ? err.message
          : 'That did not work',
    );
  };

  const reason = attentionReason(task);
  const paused = task.status === 'paused' || task.status === 'failed';
  const completed = task.status === 'completed';
  const next = nextRunLabel(task.next_run_at);
  const TileIcon = reason
    ? AlertCircle
    : completed
      ? Check
      : paused
        ? Pause
        : CalendarClock;

  // One line under the title: what it does on a schedule, where, and what it
  // may do there. A failing task spends that line on the error instead —
  // nothing else about it matters until that is read.
  //
  // Chat mode joins the line only when it is not the default: every task that
  // predates the choice ran in a new chat, so "New chat" on each row would be
  // a constant that crowds out the project name.
  const chatMode = chatModeOf(task);
  const context = [
    scheduleSummary(task),
    projectLabel ?? 'Unknown project',
    modeLabel(task),
    chatMode === DEFAULT_TASK_CHAT_MODE ? null : chatModeLabel(chatMode),
  ]
    .filter(Boolean)
    .join(' · ');

  const onDelete = async () => {
    alsoDeleteChats.current = false;
    const confirmed = await confirm({
      title: 'Delete this scheduled task?',
      description: 'The schedule is removed permanently.',
      confirmLabel: 'Delete',
      variant: 'destructive',
      // Off by default: those chats are a record of work that outlives the
      // schedule, and a destructive default is the wrong way round.
      checkbox: {
        label: 'Also delete every chat this task created',
        onChange: (value) => {
          alsoDeleteChats.current = value;
        },
      },
    });
    if (confirmed) {
      remove.mutate(
        { taskId: task.id, deleteChats: alsoDeleteChats.current },
        { onError: onActionError },
      );
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-current={selected}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        'group flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm',
        'transition-colors hover:bg-hover',
        'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        selected && 'state-selected',
      )}
    >
      {/* Which mark says what state the task is in, the first thing you ask
          of one. Bare, like the sidebar's row icons, rather than boxed. */}
      <TileIcon
        className={cn(
          'size-4 shrink-0 self-start mt-0.5',
          reason ? 'text-warning' : 'text-muted-foreground',
        )}
        aria-hidden
      />

      {/* Two lines, not three. The next run used to sit on a line of its own
          at text-xs -- larger than the context line above it, so the tile read
          bottom-heavy and its own hierarchy ran backwards. It is its own
          right-hand column now, so a list of tasks can be read down one edge
          for when things happen rather than hunted for mid-sentence. */}
      <div className="min-w-0 flex-1 space-y-0.5">
        <span
          className="block truncate text-sm leading-5 text-foreground"
          title={task.title}
        >
          {task.title || 'Untitled task'}
        </span>
        <span className="flex items-center gap-1 text-2xs leading-4">
          {reason === 'failing' && task.last_error ? (
            <span className="truncate text-destructive" title={task.last_error}>
              {task.last_error}
            </span>
          ) : reason ? (
            <span className="truncate text-warning">{attentionLabel(reason, task)}</span>
          ) : (
            <span className="truncate text-muted-foreground" title={context}>
              {context}
            </span>
          )}
        </span>
      </div>

      {/* The next run, on the right edge where the eye can run down it. The
          actions beside it hold their width while hidden, so it does not
          shift when a row is pointed at. */}
      {!compact && task.next_run_at && (
        <span
          className={cn(
            'flex shrink-0 items-center gap-1 text-2xs leading-4 tabular-nums',
            next.overdue ? 'font-medium text-warning' : 'text-muted-foreground',
          )}
          title={task.next_run_at}
        >
          <Clock className="size-3 shrink-0" aria-hidden />
          {next.text}
        </span>
      )}

      {/* No status pill here. The section heading above the row already says
          which state it is in, the switch says whether it is on, and a row
          that needs you carries its own reason ("2 of 5 failures"). The pill
          repeated all three. The detail pane keeps one -- it has no heading
          to lean on. */}
      {/* Actions stay out of the way until the row is pointed at; the switch
          does not, because whether a task is on is part of reading it. */}
      <div
        className="flex shrink-0 items-center gap-0.5 text-muted-foreground"
        onClick={(e) => e.stopPropagation()}
      >
        {!compact && (
          <>
            <Button
              variant="ghost"
              size="icon"
              className="size-6 opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
              title={
                projectAvailable
                  ? 'Run now (extra run, schedule unaffected)'
                  : 'This project is no longer on this computer'
              }
              aria-label="Run now"
              disabled={runNow.isPending || !projectAvailable}
              onClick={() => runNow.mutate(task.id, { onError: onActionError })}
            >
              {runNow.isPending ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Play className="size-3.5" />
              )}
            </Button>
            {/* Only once a run has produced a chat. Before that the button has
                nowhere to go, and a permanently disabled control reads as
                something broken rather than something not yet earned. */}
            {task.last_chat_id && (
              <Button
                variant="ghost"
                size="icon"
                className="size-6 opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                title={
                  projectAvailable
                    ? 'Open the chat from the most recent run'
                    : 'This project is no longer on this computer'
                }
                aria-label="Open the chat from the most recent run"
                disabled={!projectAvailable}
                onClick={() =>
                  void navigate({
                    to: '/workspace/$workspaceId/chat/$chatId',
                    params: { workspaceId: task.workspace_id, chatId: task.last_chat_id! },
                  })
                }
              >
                <MessageSquare className="size-3.5" />
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-6 opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                    aria-label="More actions"
                    title="More actions"
                  />
                }
              >
                <MoreHorizontal className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem onSelect={onEdit}>
                  <Pencil className="mr-2 size-3.5" />
                  {completed ? 'Give it a new schedule' : 'Edit'}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onDuplicate}>
                  <Copy className="mr-2 size-3.5" />
                  Duplicate
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  onSelect={() => void onDelete()}
                >
                  <Trash2 className="mr-2 size-3.5" />
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
        {/* A finished task has no schedule left to switch, but still holds
            the space so the column of switches stays aligned. */}
        {completed ? (
          <span className="inline-block w-8" aria-hidden />
        ) : (
          <Switch
            checked={!paused}
            disabled={pause.isPending || resume.isPending}
            aria-label={paused ? 'Resume this task' : 'Pause this task'}
            title={paused ? 'Resume' : 'Pause'}
            onCheckedChange={(on) =>
              on
                ? resume.mutate(task.id, { onError: onActionError })
                : pause.mutate(task.id, { onError: onActionError })
            }
          />
        )}
      </div>
      {confirmDialog}
    </div>
  );
}
