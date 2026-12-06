import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Eye, Square } from 'lucide-react';
import { isActiveTask, type ChatTask } from 'cairnly-runtime-bindings/structured';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import { openTaskInPane } from '@/chat-dock/dock-actions';
import { useElapsed } from '@/features/chat/hooks/use-elapsed';
import { useTaskControls } from '@/features/chat/hooks/use-task-controls';
import { outputTail, terminalCommand, terminalState, terminalTitle, type TerminalState } from '@/features/chat/lib/task-chips';
import { TerminalGlyph, WatchGlyph } from '../task-glyphs';

/** The hover cards' quiet buttons: View output, Stop, Stop monitoring. */
export const CARD_BUTTON_CLASS = 'gap-1 px-1.5 font-normal text-muted-foreground';

type Controls = ReturnType<typeof useTaskControls>;

const TERMINAL_STATE_KEY: Record<TerminalState, string> = {
  running: 'chat_details_running',
  done: 'subagent_state_done',
  failed: 'subagent_state_failed',
  stopped: 'subagent_state_stopped',
};

/** "The agent will wake up when this exits", with the way to stop waiting. */
export function WatchRow({ taskId, controls }: { taskId: string; controls: Controls }) {
  const { t } = useTranslation('chat');
  return (
    <div className="flex flex-col gap-1" data-agents-card-watch>
      <div className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <Eye aria-hidden className="mt-0.5 size-3.5 shrink-0 text-primary" />
        <span className="min-w-0 flex-1">{t('tasks_monitored')}</span>
        {controls.canControl && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={cn(CARD_BUTTON_CLASS, '-my-0.5 shrink-0')}
            disabled={controls.isBusy('unwatch', taskId)}
            onClick={() => void controls.stopWatching(taskId)}
          >
            {t('task_monitor_stop')}
          </Button>
        )}
      </div>
      {controls.hasFailed('unwatch', taskId) && (
        <p role="alert" className="text-xs text-destructive">{t('task_monitor_stop_error')}</p>
      )}
    </div>
  );
}

/** A running background command at a glance: what it is, how long, what it last said, and the ways to open or kill it. */
export function TerminalCard({
  task,
  watched,
  workspaceId,
  chatId,
  paneId,
}: {
  task: ChatTask;
  watched: boolean;
  workspaceId: string;
  chatId: string;
  paneId?: string;
}) {
  const { t } = useTranslation('chat');
  const controls = useTaskControls(workspaceId, chatId);
  const shell = task.shell!;
  const state = terminalState(task);
  const running = isActiveTask(task) && state === 'running';
  const elapsed = useElapsed(shell.started_at, shell.ended_at ?? null, running);
  const title = terminalTitle(task) || t('tasks_kind_terminal');
  const command = terminalCommand(task);
  const tail = outputTail(shell.output, 2);
  return (
    <div className="flex flex-col gap-2 text-sm" data-agents-card={task.taskId} data-agents-card-kind="terminal">
      <div className="flex items-start gap-2">
        <TerminalGlyph state={state} watched={watched} className="mt-0.5" />
        <p className={cn(
          'line-clamp-2 min-w-0 flex-1 wrap-break-word text-foreground',
          !shell.description?.trim() && 'font-mono text-xs leading-5',
        )}
        >
          {title}
        </p>
      </div>
      <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        <span>{t(TERMINAL_STATE_KEY[state])}</span>
        {elapsed && (<><span aria-hidden>·</span><span className="tabular-nums">{elapsed}</span></>)}
        {shell.pid != null && (<><span aria-hidden>·</span><span className="tabular-nums">{t('tasks_pid', { pid: shell.pid })}</span></>)}
      </p>
      {command && (
        <p className="line-clamp-2 break-all rounded-md bg-foreground/5 px-2 py-1 font-mono text-xs text-muted-foreground">
          <span aria-hidden className="text-muted-foreground/60">$ </span>{command}
        </p>
      )}
      {tail.length > 0 && (
        <div className="flex flex-col gap-0.5 font-mono text-xs text-muted-foreground/80" data-agents-card-output>
          {tail.map((line, index) => <p key={`${index}:${line}`} className="truncate" title={line}>{line}</p>)}
        </div>
      )}
      {watched && <WatchRow taskId={task.taskId} controls={controls} />}
      {(paneId || (running && controls.canControl)) && (
        <div className="-mx-1 flex flex-wrap items-center gap-1">
          {paneId && (
            <Button type="button" variant="ghost" size="xs" className={CARD_BUTTON_CLASS} onClick={() => openTaskInPane(paneId, task.taskId)}>
              {t('tasks_view_output')} <ArrowUpRight aria-hidden className="size-3" />
            </Button>
          )}
          {running && controls.canControl && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className={CARD_BUTTON_CLASS}
              disabled={controls.isBusy('kill', task.taskId)}
              onClick={() => void controls.killTerminal(task.taskId)}
            >
              <Square aria-hidden className="size-3" /> {t('tasks_stop')}
            </Button>
          )}
        </div>
      )}
      {controls.hasFailed('kill', task.taskId) && (
        <p role="alert" className="text-xs text-destructive">{t('tasks_stop_error')}</p>
      )}
    </div>
  );
}

/** A watch whose task has no record left to show: what it is waiting on, and the way to stop waiting. */
export function WatchCard({
  task,
  workspaceId,
  chatId,
  paneId,
}: {
  task: ChatTask;
  workspaceId: string;
  chatId: string;
  paneId?: string;
}) {
  const { t } = useTranslation('chat');
  const controls = useTaskControls(workspaceId, chatId);
  return (
    <div className="flex flex-col gap-2 text-sm" data-agents-card={task.taskId} data-agents-card-kind="watch">
      <div className="flex items-start gap-2">
        <WatchGlyph className="mt-0.5" />
        <p className="line-clamp-2 min-w-0 flex-1 wrap-break-word text-foreground">{task.description || t('tasks_monitoring')}</p>
      </div>
      <p className="text-xs text-muted-foreground">{t('tasks_monitoring')}</p>
      <WatchRow taskId={task.taskId} controls={controls} />
      {paneId && (
        <div className="-mx-1 flex flex-wrap items-center gap-1">
          <Button type="button" variant="ghost" size="xs" className={CARD_BUTTON_CLASS} onClick={() => openTaskInPane(paneId, task.taskId)}>
            {t('tasks_panel')} <ArrowUpRight aria-hidden className="size-3" />
          </Button>
        </div>
      )}
    </div>
  );
}
