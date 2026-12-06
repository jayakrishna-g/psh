import { EmptyState } from '@/ui/empty-state';
import { cn } from '@/lib/utils';
import React, { memo, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleXIcon,
  SquareIcon,
  SquareTerminalIcon,
} from 'lucide-react';
import { CommandOutput } from '@/features/terminal/components/CommandOutput';
import { Button } from '@/ui/button';
import { useElapsed } from '@/features/chat/hooks/use-elapsed';
import { useBackgroundTasks } from '@/features/chat/hooks/use-stream-state';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { useRenderTrace } from '@/lib/render-trace';
import type { BackgroundTask } from 'cairnly-runtime-bindings/stream-manager';
import { settle } from '@/lib/settle';

type BackgroundTasksPanelProps = {
  paneId: string;
  workspaceId: string;
  chatId: string;
  selectedShellId?: string;
};

/**
 * Side-dock panel listing every background shell started directly or handed
 * off from a foreground execute call, split into Running and Finished
 * sections. Each task is a card styled like the inline execute terminal:
 * status + `$ command` title row with shell id and live elapsed time, and —
 * expanded — separate command and xterm output sections, each copyable.
 * Output follows the app's terminal theme, font settings and scrollback.
 *
 * Reads exclusively from `backgroundTasks` in `ChatStreamState`, which the
 * runtime broadcasts on change (including out of turn while the chat is idle),
 * so cards appear, tick, and move to Finished without the user sending a turn.
 *
 * Foreground output streams inline until handoff, then this panel follows the
 * same process and includes its output from both phases.
 */
export function BackgroundTasksPanel({
  workspaceId,
  chatId,
  selectedShellId,
}: BackgroundTasksPanelProps) {
  const { t } = useTranslation('chat');
  const tasks = useBackgroundTasks(workspaceId, chatId);
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);

  const { running, finished } = useMemo(() => {
    const run: BackgroundTask[] = [];
    const fin: BackgroundTask[] = [];
    for (const task of tasks) (task.running ? run : fin).push(task);
    return { running: run, finished: fin };
  }, [tasks]);

  const emptyState = (
    <EmptyState
      icon={SquareTerminalIcon}
      title={t('no_background_tasks')}
      description={t('background_hint')}
    />
  );
  if (tasks.length === 0) return emptyState;
  if (selectedShellId) {
    const task = tasks.find((item) => item.shell_id === selectedShellId);
    return task ? (
      <div
        className="h-full overflow-y-auto p-3"
        data-background-tasks
        data-selected-shell={task.shell_id}
      >
        <BackgroundTaskCard key={task.shell_id} task={task} initiallyExpanded workspaceId={workspaceId} chatId={chatId} runtimeUrl={runtimeUrl} />
      </div>
    ) : (
      <EmptyState
        icon={SquareTerminalIcon}
        title={t('background_shell_unavailable')}
        description={t('background_select_shell')}
      />
    );
  }

  return (
    <div
      className="flex h-full flex-col gap-3 overflow-y-auto px-3 py-3"
      data-background-tasks
    >
      {running.length > 0 && (
        <Section label={t('background_section_running')} count={running.length}>
          {running.map((task) => (
            <BackgroundTaskCard key={task.shell_id} task={task} workspaceId={workspaceId} chatId={chatId} runtimeUrl={runtimeUrl} />
          ))}
        </Section>
      )}
      {finished.length > 0 && (
        <Section
          label={t('background_section_finished')}
          count={finished.length}
        >
          {finished.map((task) => (
            <BackgroundTaskCard key={task.shell_id} task={task} workspaceId={workspaceId} chatId={chatId} runtimeUrl={runtimeUrl} />
          ))}
        </Section>
      )}
    </div>
  );
}

function Section({
  label,
  count,
  children,
}: {
  label: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="px-0.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label} · {count}
      </div>
      <div className="flex flex-col gap-2">{children}</div>
    </div>
  );
}

/**
 * Memoized by content, not object identity: the poller rebuilds every task
 * object on each snapshot, but cards whose fields are unchanged (typically
 * every finished shell, plus running ones between output growth) skip the
 * re-render entirely — no React reconciliation, no ANSI re-parse.
 */
const BackgroundTaskCard = memo(function BackgroundTaskCard({
  task,
  initiallyExpanded = false,
  workspaceId,
  chatId,
  runtimeUrl,
}: {
  task: BackgroundTask;
  initiallyExpanded?: boolean;
  workspaceId: string;
  chatId: string;
  runtimeUrl: string | null;
}) {
  const { t } = useTranslation('chat');
  useRenderTrace(`BgCard:${task.shell_id}`);
  const [expanded, setExpanded] = useState(initiallyExpanded || task.running);
  const { stopping, handleStop } = useStopBackgroundTask(task, workspaceId, chatId, runtimeUrl);
  const elapsed = useElapsed(task.started_at, task.ended_at, task.running);
  const description = task.description?.trim();

  return (
    <div className="rounded-lg border border-border/60 bg-muted/20 text-foreground">
      {/* Title bar: expand trigger + command + shell id + elapsed, and a stop
          button while the shell runs. */}
      <div className="flex w-full items-center gap-2 px-3 py-2 text-xs">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          onClick={() => setExpanded((e) => !e)}
        >
          {expanded ? (
            <ChevronDownIcon className="h-3 w-3 shrink-0" />
          ) : (
            <ChevronRightIcon className="h-3 w-3 shrink-0" />
          )}
          <StatusIcon task={task} />
          <StatusPill task={task} />
          <span
            className={cn('min-w-0 flex-1 truncate text-xs text-foreground/70', !description && 'terminal-text font-mono')}
            title={task.command}
          >
            {description || <><span className="select-none text-muted-foreground/60">$ </span>{task.command}</>}
          </span>
          <code className="shrink-0 font-mono text-xs text-muted-foreground/60">
            {task.shell_id}
          </code>
          {elapsed && (
            <span
              className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground"
              title={task.running ? t('background_elapsed_running', { duration: elapsed }) : t('background_elapsed_ran', { duration: elapsed })}
            >
              {elapsed}
            </span>
          )}
        </button>
        {task.running && runtimeUrl && (
          <Button
            variant="destructive"
            size="icon-xs"
            className="shrink-0"
            onClick={handleStop}
            disabled={stopping}
            title={t('background_stop')}
            aria-label={t('background_stop')}
          >
            <SquareIcon size="1em" />
          </Button>
        )}
      </div>
      {expanded && <BackgroundTaskDetails task={task} workspaceId={workspaceId} chatId={chatId} runtimeUrl={runtimeUrl} showControls={false} />}
    </div>
  );
}, (prev, next) => (
  prev.workspaceId === next.workspaceId
  && prev.initiallyExpanded === next.initiallyExpanded
  && prev.chatId === next.chatId
  && prev.runtimeUrl === next.runtimeUrl
  && (
    prev.task === next.task
    || (
      prev.task.shell_id === next.task.shell_id
      && prev.task.running === next.task.running
      && prev.task.exit_code === next.task.exit_code
      && prev.task.started_at === next.task.started_at
      && prev.task.ended_at === next.task.ended_at
      && prev.task.command === next.task.command
      && prev.task.description === next.task.description
      && prev.task.output === next.task.output
    )
  )
));

/** Output and controls without another task header or disclosure. */
export function BackgroundTaskDetails({ task, workspaceId, chatId, runtimeUrl, showControls = true }: {
  task: BackgroundTask; workspaceId: string; chatId: string; runtimeUrl: string | null; showControls?: boolean;
}) {
  const { t } = useTranslation('chat');
  const { stopping, handleStop } = useStopBackgroundTask(task, workspaceId, chatId, runtimeUrl);
  const elapsed = useElapsed(task.started_at, task.ended_at, task.running);
  return <div data-background-task-output={task.shell_id}>
    {showControls && <div className="flex flex-wrap items-center gap-2 px-3 pt-2 text-xs text-muted-foreground">
      <code>{task.shell_id}</code>
      {elapsed && <span className="font-mono tabular-nums">{elapsed}</span>}
      {!task.running && task.exit_code != null && <span>{t('background_exit_code', { code: task.exit_code })}</span>}
      {task.running && runtimeUrl && <Button variant="ghost" size="xs" className="ml-auto" onClick={handleStop} disabled={stopping}
        data-task-stop title={t('background_stop')}><SquareIcon size="1em" data-icon="inline-start" />{t('tasks_stop')}</Button>}
    </div>}
    <CommandOutput command={task.command} output={task.output} isStreaming={task.running} scrollFade />
  </div>;
}

function useStopBackgroundTask(task: BackgroundTask, workspaceId: string, chatId: string, runtimeUrl: string | null) {
  const [stopping, setStopping] = useState(false);
  const handleStop = async () => {
    if (stopping || !task.running || !runtimeUrl) return;
    setStopping(true);
    // The next snapshot keeps the task visible and Stop can be retried.
    await settle(async () => {
      await desktopStreamManager.killBackgroundTask({ workspaceId, runtimeUrl, chatId }, task.shell_id);
    });
    setStopping(false);
  };
  return { stopping, handleStop };
}

function StatusIcon({ task }: { task: BackgroundTask }) {
  // Running shells get the stop button instead — no spinner.
  if (task.running) return null;
  if (task.exit_code && task.exit_code !== 0)
    return <CircleXIcon className="h-3 w-3 shrink-0 text-destructive" />;
  return <CircleCheckIcon className="h-3 w-3 shrink-0 text-success" />;
}

function StatusPill({ task }: { task: BackgroundTask }) {
  const { t } = useTranslation('chat');
  if (task.running) {
    return (
      <span className="rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">
        {t('status_running')}
      </span>
    );
  }
  const failed = task.exit_code != null && task.exit_code !== 0;
  const cls = failed
    ? 'bg-destructive/15 text-destructive'
    : 'bg-success/10 text-success';
  const label =
    task.exit_code != null
      ? t('background_exit_code', { code: task.exit_code })
      : t('status_completed');
  return (
    <span className={`rounded px-1.5 py-0.5 font-medium ${cls}`}>{label}</span>
  );
}
