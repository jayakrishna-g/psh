import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Check, ChevronRight, Copy, Square, WifiOff } from 'lucide-react';
import type { ActivityStep, ToolCallItem } from 'cairnly-runtime-bindings/timeline';
import type { SubAgentTask, SubAgentToolCall } from 'cairnly-runtime-bindings/structured';
import { Button } from '@/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { openTaskInPane } from '@/chat-dock/dock-actions';
import { useTaskControls } from '@/features/chat/hooks/use-task-controls';
import { isAgentActive, type AgentView } from '@/features/chat/lib/subagent-view';
import { cn } from '@/lib/utils';
import { MarkdownResponse } from './message-bubble/markdown-response';
import { ReasoningBlock } from './message-bubble/reasoning-block';
import { ToolCallPanel } from './message-bubble/tool-call-panel';
import { ToolGroupPanel } from './message-bubble/tool-ui/tool-group';
import { groupActivitySteps } from './message-bubble/tool-ui/tool-groups';
import { formatWorkDuration } from './message-bubble/assistant-message-layout';

/**
 * A sub-agent's thoughts and steps, read the way the main chat reads them: its
 * steps as the same rows (a tool's verb, what it acted on, the diff or excerpt
 * when opened), runs of them folded under one summary ("Read 3 files · Ran 2
 * commands"), closed until opened.
 */
export function SubAgentSteps({ task }: { task: SubAgentTask }) {
  const [openSteps, setOpenSteps] = useState<ReadonlySet<string>>(() => new Set());
  const toggleStep = useCallback((id: string) => {
    setOpenSteps((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);
  const running = !['completed', 'error', 'aborted'].includes(task.status);
  const lastStep = task.toolCalls[task.toolCalls.length - 1];
  const steps: ActivityStep[] = task.toolCalls.map((call) => ({ kind: 'tool-call', item: toToolCallItem(call) }));
  const renderStep = (step: ActivityStep) => {
    if (step.kind !== 'tool-call') return null;
    const call = step.item;
    return (
      <ToolCallPanel
        key={call.id}
        id={call.id}
        name={call.name}
        args={call.args ?? ''}
        state={call.state}
        output={call.output}
        isError={call.isError}
        isOpen={openSteps.has(call.id)}
        onToggle={toggleStep}
        isActive={running && call.id === lastStep?.toolCallId}
      />
    );
  };

  return (
    <div className="flex flex-col gap-1 **:data-tool-row:text-xs [&_.text-sm]:text-xs">
      {task.thinking && <ReasoningBlock compact content={task.thinking} isStreaming={running && !lastStep && !task.text} />}
      {task.toolCalls.length > 0 && (
        <div className="flex flex-col gap-0.5" data-subagent-steps>
          {groupActivitySteps(steps).map((entry) => {
            if (entry.kind === 'step') return renderStep(entry.step);
            if (entry.kind === 'delegation') return entry.entries.map(({ step }) => renderStep(step));
            return (
              <ToolGroupPanel
                key={entry.id}
                workspaceId=""
                chatId={null}
                id={entry.id}
                calls={entry.calls}
                streaming={running && entry.entries[entry.entries.length - 1]!.index === steps.length - 1}
                isOpen={openSteps.has(entry.id)}
                onToggle={toggleStep}
              >
                {entry.entries.map(({ step }) => renderStep(step))}
              </ToolGroupPanel>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * A sub-agent's whole run, for the Tasks panel: its steps, its words and final
 * result as prose, and the technical facts (type, count, time, id) in one quiet
 * line at the end.
 */
export function SubAgentTaskDetails({ task, showFinalOutput = false }: { task: SubAgentTask; showFinalOutput?: boolean }) {
  const { t } = useTranslation('chat');
  const running = !['completed', 'error', 'aborted'].includes(task.status);
  const duration = task.completedAt && task.completedAt >= task.startedAt
    ? formatWorkDuration(task.completedAt - task.startedAt)
    : null;
  // The result reads as prose below; the live text shows while the run goes,
  // or when it says more than the result does.
  const showText = task.text && (!showFinalOutput || task.text !== task.output);
  const showResult = task.status === 'completed' && task.output && showFinalOutput;

  return (
    <div className="flex flex-col gap-3 px-3 py-3 text-xs" data-subagent-task-output={task.taskId}>
      <StatusDetail task={task} />

      <SubAgentSteps task={task} />

      {showText && (
        <MarkdownResponse className="typeset-compact text-foreground/85" isStreaming={running}>{task.text}</MarkdownResponse>
      )}

      {showResult && (
        <section className="flex flex-col gap-1.5 border-t border-border/60 pt-3" data-subagent-result>
          <h4 className="text-xs font-medium text-muted-foreground">{t('final_output')}</h4>
          <MarkdownResponse className="typeset-compact text-foreground/90">{task.output ?? ''}</MarkdownResponse>
        </section>
      )}

      {task.status === 'error' && task.error && (
        <div role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">{task.error}</div>
      )}

      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground/70" data-subagent-facts>
        <span>{task.subagentType}</span>
        <span aria-hidden>·</span>
        <span>{t(task.toolCalls.length === 1 ? 'tool_call_count' : 'tool_call_count_plural', { count: task.toolCalls.length })}</span>
        {duration && (<><span aria-hidden>·</span><span className="tabular-nums">{duration}</span></>)}
        <CopyId id={task.taskId} />
      </div>
    </div>
  );
}

/**
 * One subagent opened in the transcript: its brief, its report first (a few
 * lines, "Show full report" for the rest), then the work folded behind
 * "Worked for 4m 12s · 47 tool calls", and the ways to open or stop it. A
 * subagent whose own record has not arrived shows what its spawn call returned.
 */
export function SubAgentInlineDetails({
  view,
  workspaceId,
  chatId,
  paneId,
}: {
  view: AgentView;
  workspaceId: string;
  chatId: string | null;
  paneId?: string;
}) {
  const { t } = useTranslation('chat');
  const { task, call } = view;
  const controls = useTaskControls(workspaceId, chatId);
  const active = isAgentActive(view.state);
  const report = task?.output ?? (view.state === 'done' ? call.output : undefined);
  const stepCount = task?.toolCalls.length ?? 0;
  const hasWork = Boolean(task && (stepCount > 0 || task.thinking || (active && task.text)));
  const duration = task?.completedAt && task.completedAt >= task.startedAt
    ? formatWorkDuration(task.completedAt - task.startedAt)
    : null;
  const stepsText = t(stepCount === 1 ? 'tool_call_count' : 'tool_call_count_plural', { count: stepCount });
  let foldLabel: string;
  if (active) {
    foldLabel = stepCount > 0
      ? t('subagent_work_live', { count: stepCount })
      : t('subagent_detail_thinking');
  } else if (duration) {
    foldLabel = stepCount > 0 ? `${t('worked_for', { duration })} · ${stepsText}` : t('worked_for', { duration });
  } else {
    foldLabel = stepsText;
  }

  return (
    <div className="ml-7 flex flex-col gap-2 pb-2 pt-0.5 text-xs" data-subagent-details={view.callId}>
      {view.brief && <p className="line-clamp-3 text-xs text-muted-foreground" title={view.description}>{view.brief}</p>}
      {report && <ClampedReport text={report} />}
      {task?.status === 'error' && task.error && (
        <div role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">{task.error}</div>
      )}
      {task && hasWork && (
        <Collapsible defaultOpen={active}>
          <CollapsibleTrigger
            render={
              <button
                type="button"
                className="group/fold flex items-center gap-1 rounded-sm py-0.5 text-xs text-muted-foreground/80 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
                data-subagent-fold
              />
            }
          >
            <ChevronRight aria-hidden className="size-3.5 transition-transform group-data-panel-open/fold:rotate-90" />
            {foldLabel}
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-1">
            <SubAgentSteps task={task} />
            {task.text && active && (
              <MarkdownResponse className="typeset-compact mt-1 text-foreground/85" isStreaming>{task.text}</MarkdownResponse>
            )}
          </CollapsibleContent>
        </Collapsible>
      )}
      {task && (paneId || (active && task.canStop && controls.canControl)) && (
        <div className="flex flex-wrap items-center gap-1">
          {paneId && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="gap-1 px-1.5 font-normal text-muted-foreground"
              onClick={() => openTaskInPane(paneId, task.taskId)}
            >
              {t('tasks_view_transcript')} <ArrowUpRight aria-hidden className="size-3" />
            </Button>
          )}
          {active && task.canStop && controls.canControl && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="gap-1 px-1.5 font-normal text-muted-foreground"
              disabled={controls.isBusy('stop', task.taskId)}
              onClick={() => void controls.stopAgent(task.taskId)}
            >
              <Square aria-hidden className="size-3" /> {t('tasks_stop')}
            </Button>
          )}
        </div>
      )}
      {task && controls.hasFailed('stop', task.taskId) && (
        <p role="alert" className="text-xs text-destructive">{t('tasks_stop_error')}</p>
      )}
    </div>
  );
}

/** A report held to a few lines until asked for, so a long one does not take the transcript. */
function ClampedReport({ text }: { text: string }) {
  const { t } = useTranslation('chat');
  const box = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (element && !full) setOverflowing(element.scrollHeight > element.clientHeight + 1);
  }, [text, full]);
  return (
    <section className="flex flex-col gap-1" data-subagent-report>
      <div ref={box} className={cn('min-w-0', !full && 'max-h-36 overflow-hidden')}>
        <MarkdownResponse className="typeset-compact text-foreground/90">{text}</MarkdownResponse>
      </div>
      {(overflowing || full) && (
        <button
          type="button"
          className="self-start rounded-sm text-xs text-primary hover:underline focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => setFull((current) => !current)}
        >
          {t(full ? 'subagent_report_hide' : 'subagent_report_show')}
        </button>
      )}
    </section>
  );
}

/** The task id, out of the way: a button that copies it. */
function CopyId({ id }: { id: string }) {
  const { t } = useTranslation('chat');
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="ml-auto h-5 gap-1 px-1.5 font-mono text-xs font-normal text-muted-foreground/70 hover:text-foreground"
      title={t('subagent_copy_id')}
      aria-label={t('subagent_copy_id')}
      onClick={() => {
        void navigator.clipboard?.writeText(id).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }).catch(() => {});
      }}
    >
      {copied ? <Check aria-hidden className="size-3" /> : <Copy aria-hidden className="size-3" />}
      <span className="max-w-32 truncate">{id}</span>
    </Button>
  );
}

const STATUS_DETAIL_KEYS: Partial<Record<SubAgentTask['status'], string>> = {
  waiting_for_connection: 'subagent_status_waiting_for_connection',
  retrying: 'subagent_status_retrying',
  compacting: 'subagent_status_compacting',
  awaiting_parent: 'subagent_status_awaiting_parent',
};

function StatusDetail({ task }: { task: SubAgentTask }) {
  const { t } = useTranslation('chat');
  const key = STATUS_DETAIL_KEYS[task.status];
  if (!key) return null;
  const detail =
    task.status === 'retrying' && task.retryAttempt !== undefined && task.maxRetries !== undefined
      ? t('subagent_status_retrying_attempt', { attempt: task.retryAttempt, max: task.maxRetries })
      : t(key);
  return (
    <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
      {task.status === 'waiting_for_connection' && <WifiOff aria-hidden className="size-3.5" />}
      {detail}
    </p>
  );
}

/** A subagent's call as the main transcript's tool-call item, so the same grouping reads it. */
function toToolCallItem(call: SubAgentToolCall): ToolCallItem {
  return {
    type: 'tool_call',
    id: call.toolCallId,
    name: call.name,
    args: call.args,
    state: call.state,
    output: call.result,
    isError: call.isError,
  };
}
