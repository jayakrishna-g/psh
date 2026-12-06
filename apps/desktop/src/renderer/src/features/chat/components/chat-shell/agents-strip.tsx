import { Fragment, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, ArrowUpRight, ChevronRight, Square } from 'lucide-react';
import type { SubAgentTask } from 'cairnly-runtime-bindings/structured';
import { isActiveTask } from 'cairnly-runtime-bindings/structured';
import { Button } from '@/ui/button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/ui/hover-card';
import { cn } from '@/lib/utils';
import { openTaskInPane } from '@/chat-dock/dock-actions';
import { useElapsed } from '@/features/chat/hooks/use-elapsed';
import { useTaskControls } from '@/features/chat/hooks/use-task-controls';
import { useSubAgentTasks, useTasks } from '@/features/chat/hooks/use-stream-state';
import { useToolLabelLocale } from '@/features/chat/hooks/use-tool-label-locale';
import {
  agentDetail,
  agentSeed,
  agentState,
  countAgents,
  isAgentActive,
  stripAgents,
  subagentTitle,
} from '@/features/chat/lib/subagent-view';
import { stripOrphanWatches, stripTerminals } from '@/features/chat/lib/task-chips';
import { AgentCountsText } from '../agent-counts-text';
import { SubagentAvatar } from '../subagent-avatar';
import { CARD_BUTTON_CLASS, WatchRow } from './strip-cards';
import { TaskChips } from './strip-chips';
import { ComposerAttachment } from '../composer-attachment';

/** The faces the strip shows before "+N". */
const STRIP_FACES = 8;

type AgentsStripProps = {
  workspaceId: string;
  chatId: string;
  paneId?: string;
  /** Opens the Tasks panel, or closes it when it is open. */
  onToggleTasks?: () => void;
};

/**
 * What is working for this chat, tucked on the composer's top edge: the
 * subagents' faces with how many work, wait or are done, then the background
 * terminals and watches as chips in the same ring. Hover one for its card; click
 * it for its transcript or output, or the counts for the whole Tasks panel. It is
 * there while something runs and gone when nothing does.
 */
export function AgentsStrip({ workspaceId, chatId, paneId, onToggleTasks }: AgentsStripProps) {
  const { t } = useTranslation('chat');
  const subagents = useSubAgentTasks(workspaceId, chatId);
  const tasks = useTasks(workspaceId, chatId);
  const agents = useMemo(() => stripAgents(subagents), [subagents]);
  const terminals = useMemo(() => stripTerminals(tasks), [tasks]);
  const watches = useMemo(() => stripOrphanWatches(tasks), [tasks]);
  const watchedIds = useMemo(() => new Set(tasks.filter((task) => task.monitored).map((task) => task.taskId)), [tasks]);
  const activeCount = tasks.filter(isActiveTask).length;
  if (agents.length === 0 && activeCount === 0 && watchedIds.size === 0) return null;

  const counts = countAgents(agents.map((task) => agentState(task, null)));
  const hasChips = terminals.length + watches.length > 0;
  const facts: string[] = [];
  if (agents.length > 0 && terminals.length > 0) facts.push(t('agents_strip_terminals', { count: terminals.length }));
  if (watchedIds.size > 0) facts.push(t('tasks_monitored_count', { count: watchedIds.size }));
  return (
    <ComposerAttachment
      edge="top"
      data-agents-strip
      role="status"
      aria-live="polite"
      className="flex min-w-0 items-center gap-1 px-2 pt-1 text-xs text-muted-foreground"
    >
      {agents.length > 0 && (
        <Faces agents={agents} watchedIds={watchedIds} workspaceId={workspaceId} chatId={chatId} paneId={paneId} />
      )}
      {hasChips && (
        <TaskChips
          terminals={terminals}
          watches={watches}
          watchedIds={watchedIds}
          workspaceId={workspaceId}
          chatId={chatId}
          paneId={paneId}
        />
      )}
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="min-w-0 flex-1 justify-start gap-1.5 px-1.5 font-normal text-muted-foreground"
        onClick={onToggleTasks}
        disabled={!onToggleTasks}
        title={t('tasks_panel')}
      >
        {agents.length > 0 ? (
          <AgentCountsText counts={counts} />
        ) : (
          <>
            {!hasChips && <Activity aria-hidden />}
            <span className="min-w-0 truncate text-foreground">
              {activeCount > 0 ? t('tasks_active_count', { count: activeCount }) : t('tasks_panel')}
            </span>
          </>
        )}
        {facts.map((fact) => (
          <Fragment key={fact}>
            <span aria-hidden className="text-muted-foreground/40">·</span>
            <span className="shrink-0 tabular-nums">{fact}</span>
          </Fragment>
        ))}
        <ChevronRight aria-hidden className="size-3 shrink-0 opacity-60" />
      </Button>
    </ComposerAttachment>
  );
}

/** The agents' faces, overlapped; the ones still working first when not all fit. */
function Faces({
  agents,
  watchedIds,
  workspaceId,
  chatId,
  paneId,
}: {
  agents: readonly SubAgentTask[];
  watchedIds: ReadonlySet<string>;
  workspaceId: string;
  chatId: string;
  paneId?: string;
}) {
  const ordered = agents.length > STRIP_FACES
    ? [...agents].sort((a, b) => Number(isAgentActive(agentState(b, null))) - Number(isAgentActive(agentState(a, null))))
    : agents;
  const shown = ordered.slice(0, STRIP_FACES);
  const hidden = agents.length - shown.length;
  return (
    <span className="flex shrink-0 items-center pl-1" data-agents-faces>
      {shown.map((task, index) => (
        <Face
          key={task.taskId}
          task={task}
          watched={watchedIds.has(task.taskId)}
          overlap={index > 0}
          layer={shown.length - index}
          workspaceId={workspaceId}
          chatId={chatId}
          paneId={paneId}
        />
      ))}
      {hidden > 0 && <span className="ml-1.5 tabular-nums text-muted-foreground/70">+{hidden}</span>}
    </span>
  );
}

function Face({
  task,
  watched,
  overlap,
  layer,
  workspaceId,
  chatId,
  paneId,
}: {
  task: SubAgentTask;
  watched: boolean;
  overlap: boolean;
  layer: number;
  workspaceId: string;
  chatId: string;
  paneId?: string;
}) {
  const { t } = useTranslation('chat');
  return (
    <HoverCard openDelay={120} closeDelay={60}>
      <HoverCardTrigger
        render={
          <button
            type="button"
            aria-label={subagentTitle(task.description) || t('subagent')}
            className={cn(
              'relative rounded-full bg-background focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
              overlap && '-ml-1',
            )}
            style={{ zIndex: layer }}
            onClick={paneId ? () => openTaskInPane(paneId, task.taskId) : undefined}
            data-agents-face={task.taskId}
          />
        }
      >
        <SubagentAvatar seed={agentSeed(task)} state={agentState(task, null)} watched={watched} />
      </HoverCardTrigger>
      <HoverCardContent side="top" align="start" className="w-72 p-3">
        <FaceCard task={task} watched={watched} workspaceId={workspaceId} chatId={chatId} paneId={paneId} />
      </HoverCardContent>
    </HoverCard>
  );
}

/** One subagent at a glance: what it is for, how it is doing, what it is on, and the ways to open or stop it. */
function FaceCard({
  task,
  watched,
  workspaceId,
  chatId,
  paneId,
}: {
  task: SubAgentTask;
  watched: boolean;
  workspaceId: string;
  chatId: string;
  paneId?: string;
}) {
  const { t } = useTranslation('chat');
  const locale = useToolLabelLocale();
  const controls = useTaskControls(workspaceId, chatId);
  const state = agentState(task, null);
  const active = isAgentActive(state);
  const detail = agentDetail(state, task, null, locale);
  const detailText = detail.kind === 'status' ? t(detail.key) : detail.text;
  const elapsed = useElapsed(
    task.startedAt / 1000,
    task.completedAt != null ? task.completedAt / 1000 : null,
    active,
  );
  const canStop = active && task.canStop && controls.canControl;
  return (
    <div className="flex flex-col gap-2 text-sm" data-agents-card={task.taskId}>
      <div className="flex items-start gap-2">
        <SubagentAvatar seed={agentSeed(task)} state={state} watched={watched} className="mt-0.5" />
        <p className="line-clamp-3 min-w-0 flex-1 text-foreground">{subagentTitle(task.description) || t('subagent')}</p>
      </div>
      <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        <span className={cn(state === 'waiting' && 'text-warning', state === 'failed' && 'text-destructive')}>
          {t(`subagent_state_${state}`)}
        </span>
        {elapsed && (<><span aria-hidden>·</span><span className="tabular-nums">{elapsed}</span></>)}
        <span aria-hidden>·</span>
        <span>{t(task.toolCalls.length === 1 ? 'tool_call_count' : 'tool_call_count_plural', { count: task.toolCalls.length })}</span>
      </p>
      {detailText && <p className="line-clamp-2 text-xs text-muted-foreground/80">{detailText}</p>}
      {watched && <WatchRow taskId={task.taskId} controls={controls} />}
      {(paneId || canStop) && (
        <div className="-mx-1 flex flex-wrap items-center gap-1">
          {paneId && (
            <Button type="button" variant="ghost" size="xs" className={CARD_BUTTON_CLASS} onClick={() => openTaskInPane(paneId, task.taskId)}>
              {t('tasks_view_transcript')} <ArrowUpRight aria-hidden className="size-3" />
            </Button>
          )}
          {canStop && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className={CARD_BUTTON_CLASS}
              disabled={controls.isBusy('stop', task.taskId)}
              onClick={() => void controls.stopAgent(task.taskId)}
            >
              <Square aria-hidden className="size-3" /> {t('tasks_stop')}
            </Button>
          )}
        </div>
      )}
      {controls.hasFailed('stop', task.taskId) && (
        <p role="alert" className="text-xs text-destructive">{t('tasks_stop_error')}</p>
      )}
    </div>
  );
}
