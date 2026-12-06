import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, ChevronRightIcon, RadioIcon, SquareIcon } from 'lucide-react';
import { isActiveTask, type ChatTask } from 'cairnly-runtime-bindings/structured';
import { useTasks } from '../hooks/use-stream-state';
import { useToolLabelLocale } from '../hooks/use-tool-label-locale';
import { formatToolLabel } from 'cairnly-runtime-bindings/tool-labels';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import { Button } from '@/ui/button';
import { Badge } from '@/ui/badge';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/ui/card';
import { EmptyState } from '@/ui/empty-state';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { BackgroundTaskDetails } from './background-tasks-panel';
import { SubAgentTaskDetails } from './subagent-panel';
import { SubagentAvatar } from './subagent-avatar';
import { agentSeed, agentState } from '@/features/chat/lib/subagent-view';
import { TaskMonitorDetails } from './task-monitor-panel';
import { settle } from '@/lib/settle';

const taskKey = (task: ChatTask) => `${task.kind}:${task.taskId}:${task.startedAt}`;

type Props = {
  paneId: string;
  workspaceId: string;
  chatId: string;
  selectedTaskId?: string;
  onSelectTask?: (taskId: string | undefined) => void;
};

export function TasksPanel({ workspaceId, chatId, selectedTaskId, onSelectTask }: Props) {
  const { t } = useTranslation('chat');
  const tasks = useTasks(workspaceId, chatId);
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const [selection, setSelection] = useState(selectedTaskId);
  const [historyOpen, setHistoryOpen] = useState(false);
  useEffect(() => setSelection(selectedTaskId), [selectedTaskId, workspaceId, chatId]);
  useEffect(() => { setHistoryOpen(false); }, [workspaceId, chatId]);
  const select = (id?: string) => { setSelection(id); onSelectTask?.(id); };
  const active = tasks.filter(isActiveTask);
  const completed = tasks.filter(task => !isActiveTask(task));
  const finishedAt = (task: ChatTask) => endedAt(task) ?? task.startedAt;
  const recent = completed.reverse().sort((a, b) => finishedAt(b) - finishedAt(a)).slice(0, 50);
  const selectedFinished = completed.find(task => task.taskId === selection);
  if (selectedFinished && !recent.includes(selectedFinished)) recent.unshift(selectedFinished);
  const finished = recent.slice(0, 50);
  const selectedIsFinished = finished.some(task => task.taskId === selection);
  useEffect(() => { if (selectedIsFinished) setHistoryOpen(true); }, [selectedIsFinished, selection, workspaceId, chatId]);
  const row = (task: ChatTask) => <TaskCard key={JSON.stringify([workspaceId, chatId, taskKey(task)])} task={task} open={selection === task.taskId} select={select}
    workspaceId={workspaceId} chatId={chatId} runtimeUrl={runtimeUrl} />;
  return <div className="flex h-full min-h-0 min-w-0 flex-col gap-3 overflow-y-auto p-2" data-tasks-panel data-selected-task-id={selection}>
    {active.length > 0 && <section className="flex min-w-0 shrink-0 flex-col gap-1.5">
      <h3 className="text-xs text-muted-foreground">{t('background_section_running')} · {active.length}</h3>
      {active.map(row)}
    </section>}
    {finished.length > 0 && <Collapsible className="min-w-0 shrink-0" open={historyOpen} onOpenChange={open => {
      setHistoryOpen(open);
      if (!open && selectedIsFinished) select();
    }}>
      <CollapsibleTrigger render={<Button variant="ghost" size="xs" className="group min-w-0 justify-start px-0 font-normal" data-task-history-trigger />}>
        {t('background_section_finished')} · {finished.length}
        <ChevronRightIcon size="1em" data-icon="inline-end" className="group-data-panel-open:rotate-90" />
        {finished.some(task => task.status === 'failed') && <span className="text-destructive">{t('task_monitor_failed_count', { count: finished.filter(task => task.status === 'failed').length })}</span>}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-1.5 pt-1.5">{finished.map(row)}</CollapsibleContent>
    </Collapsible>}
    {!active.length && !finished.length && <EmptyState icon={Activity} title={t('tasks_empty')} description={t('tasks_hint')} />}
  </div>;
}

function TaskCard({ task, open, select, workspaceId, chatId, runtimeUrl }: {
  task: ChatTask; open: boolean; select: (id?: string) => void; workspaceId: string; chatId: string; runtimeUrl: string | null;
}) {
  const { t } = useTranslation('chat');
  const elapsed = useTaskElapsed(task);
  const locale = useToolLabelLocale();
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState(false);
  const stopPending = useRef(false);
  const running = isActiveTask(task);
  const canStop = running && Boolean(task.shell?.running || task.subagent?.canStop);
  useEffect(() => { if (!running) setError(false); }, [running]);
  const stop = async () => {
    if (!runtimeUrl || stopPending.current) return;
    stopPending.current = true;
    setStopping(true);
    setError(false);
    const target = { workspaceId, chatId, runtimeUrl };
    const stopped = await settle(() => (task.kind === 'shell'
      ? desktopStreamManager.killBackgroundTask(target, task.taskId)
      : desktopStreamManager.stopTask(target, task.taskId)));
    if (!stopped.ok || !stopped.value) setError(true);
    stopPending.current = false;
    setStopping(false);
  };
  const currentCall = task.subagent?.toolCalls.slice().reverse().find(call => call.state === 'started');
  const activity = currentCall ? formatToolLabel(currentCall.name, currentCall.args, currentCall.state, locale).verb : undefined;
  const link = t(task.kind === 'shell' ? 'tasks_view_output' : 'tasks_view_transcript');
  return <Collapsible className="min-w-0" open={open} onOpenChange={value => select(value ? task.taskId : undefined)} data-task={task.taskId} data-task-kind={task.kind}>
    <Card className="min-w-0 rounded-lg border-border/60 bg-muted/20 text-foreground shadow-none">
      <CardHeader className="space-y-1 p-2">
        <div className="flex min-w-0 items-start gap-2">
          {task.subagent && <SubagentAvatar seed={agentSeed(task.subagent)} state={agentState(task.subagent, null)} className="mt-0.5" />}
          <CardTitle className="min-w-0 flex-1 text-xs font-normal leading-5 tracking-normal"><span data-task-description className="line-clamp-2 wrap-break-word" title={task.description}>{task.description}</span></CardTitle>
          {task.monitored && <Tooltip><TooltipTrigger render={<span tabIndex={0} data-task-monitored className="shrink-0 text-muted-foreground" aria-label={t('tasks_monitored')} />}><RadioIcon size="1em" aria-hidden /></TooltipTrigger><TooltipContent>{t('tasks_monitored')}</TooltipContent></Tooltip>}
          {canStop && <Button variant="ghost" size="icon-xs" className="text-muted-foreground" data-task-stop onClick={stop} disabled={stopping || !runtimeUrl}
            aria-label={t('tasks_stop')} title={t('tasks_stop')}><SquareIcon size="1em" /></Button>}
        </div>
        <CardDescription className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span>{t(task.kind === 'shell' ? 'tasks_kind_terminal' : 'tasks_kind_agent')}</span>
          {elapsed && <span className="tabular-nums">{elapsed}</span>}
          {task.shell?.pid != null && <span data-task-pid className="tabular-nums">{t('tasks_pid', { pid: task.shell.pid })}</span>}
          {task.interrupted?.still_running && task.interrupted.pid != null && (
            <span data-task-still-running className="tabular-nums">{t('tasks_still_running', { pid: task.interrupted.pid })}</span>
          )}
        </CardDescription>
      </CardHeader>
      <CardFooter className="flex-wrap gap-x-2 gap-y-0.5 px-2 pb-2">
        {task.subagent?.modelName && <span className="text-xs text-muted-foreground">{task.subagent.modelName}</span>}
        {task.subagent?.totalTokens != null && <span className="text-xs text-muted-foreground">{t('tasks_token_count', { count: task.subagent.totalTokens, value: new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(task.subagent.totalTokens) })}</span>}
        {Boolean(task.subagent?.toolCalls.length) && <span className="text-xs text-muted-foreground">{t('tasks_tool_uses', { count: task.subagent!.toolCalls.length })}</span>}
        {activity && <span className="max-w-full truncate text-xs text-muted-foreground">{activity}</span>}
        {task.status === 'waiting_for_answer' && <Badge variant="secondary" className="font-normal">{t('task_monitor_status_waiting_for_answer')}</Badge>}
        {task.status === 'failed' && <Badge variant="secondary" className="font-normal">{t('task_monitor_status_failed')}</Badge>}
        {task.status === 'interrupted' && <Badge variant="secondary" className="font-normal" data-task-interrupted>{t('tasks_status_interrupted')}</Badge>}
        {task.shell?.exit_code != null && <span className="text-xs text-muted-foreground">{t('background_exit_code', { code: task.shell.exit_code })}</span>}
        <CollapsibleTrigger render={<Button variant="link" size="xs" className="h-auto min-w-0 max-w-full justify-start whitespace-normal px-0 py-0 font-normal" data-task-open aria-label={`${link}: ${task.description}`} />}>{link}</CollapsibleTrigger>
      </CardFooter>
      <CollapsibleContent>
        <CardContent className="p-0">
          {task.monitor && <TaskMonitorDetails monitor={task.monitor} taskDescription={task.description} workspaceId={workspaceId} chatId={chatId} runtimeUrl={runtimeUrl} />}
          {task.shell ? <BackgroundTaskDetails task={task.shell} workspaceId={workspaceId} chatId={chatId} runtimeUrl={runtimeUrl} showControls={false} />
            : task.subagent ? <SubAgentTaskDetails task={task.subagent} showFinalOutput />
              : task.interrupted ? <EmptyState icon={Activity} title={t('tasks_status_interrupted')}
                description={t(task.interrupted.still_running ? 'tasks_interrupted_still_running_hint' : 'tasks_interrupted_hint')} />
                : <EmptyState icon={Activity} title={t('task_monitor_task_unavailable')} description={t('task_monitor_task_unavailable_hint')} />}
        </CardContent>
      </CollapsibleContent>
      {error && <p role="alert" className="px-2 pb-2 text-xs text-destructive">{t('tasks_stop_error')}</p>}
    </Card>
  </Collapsible>;
}

function useTaskElapsed(task: ChatTask): string | null {
  const running = ['running', 'pending', 'waiting_for_answer'].includes(task.status);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (!task.startedAt) return null;
  const end = running ? now : endedAt(task) ?? now;
  const seconds = task.startedAt ? Math.max(0, Math.floor((end - task.startedAt) / 1000)) : 0;
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`
    : seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

/** When a finished task ended: a restart record's time wins over a settled child's. */
function endedAt(task: ChatTask): number | undefined {
  if (task.interrupted?.ended_at != null) return task.interrupted.ended_at * 1000;
  if (task.subagent?.completedAt != null) return task.subagent.completedAt;
  return task.shell?.ended_at != null ? task.shell.ended_at * 1000 : undefined;
}
