import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import type { ToolCallItem } from 'cairnly-runtime-bindings/timeline';
import { Button } from '@/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { cn } from '@/lib/utils';
import { useElapsed } from '@/features/chat/hooks/use-elapsed';
import { useInterruptedTaskByToolCall, useSubAgentTasks } from '@/features/chat/hooks/use-stream-state';
import { useSubagentHandoff } from '@/features/chat/hooks/use-subagent-handoff';
import { useToolLabelLocale } from '@/features/chat/hooks/use-tool-label-locale';
import {
  buildAgentViews,
  countAgents,
  groupSpan,
  isAgentActive,
  latestActivity,
  type AgentView,
} from '@/features/chat/lib/subagent-view';
import { AgentCountsText } from '../agent-counts-text';
import { SubagentAvatar } from '../subagent-avatar';
import { SubAgentInlineDetails } from '../subagent-panel';
import { useToolCallsUnderReview } from './tool-ui/tool-review';
import { SendToBackgroundButton } from './tool-ui/background-handoff';

/** The faces a collapsed group shows before "+N". */
const STACK_FACES = 4;

const ROW_CLASS = cn(
  'group/tool-row flex h-auto w-full min-w-0 items-center justify-start gap-2 px-0 py-1 text-left text-sm font-normal',
  'text-muted-foreground/75 hover:bg-transparent hover:text-muted-foreground',
);

type SubagentGroupProps = {
  workspaceId: string;
  chatId?: string;
  paneId?: string;
  /** Keys the group's open state: stable while more agents join the fan-out. */
  id: string;
  /** The spawn calls of one fan-out, in the order they were made. */
  calls: readonly ToolCallItem[];
  openToolPanels: ReadonlySet<string>;
  onToggleTool: (panelId: string) => void;
};

/**
 * Subagents spawned side by side, as one block in the transcript. Collapsed it
 * is a single header, the way a teammate list reads: their faces, how many
 * work, wait or are done, the latest step among them and the time since the
 * first began. Opened, each agent is a line of its own that opens in turn to
 * its report and the work behind it. One agent has no header to open first; it
 * is just its line.
 */
export function SubagentGroup({ workspaceId, chatId, paneId, id, calls, openToolPanels, onToggleTool }: SubagentGroupProps) {
  const tasks = useSubAgentTasks(workspaceId, chatId ?? null);
  const locale = useToolLabelLocale();
  const underReview = useToolCallsUnderReview();
  const views = buildAgentViews(calls, tasks, locale, underReview);
  const row = (view: AgentView) => (
    <AgentRow
      key={view.callId}
      view={view}
      workspaceId={workspaceId}
      chatId={chatId}
      paneId={paneId}
      open={openToolPanels.has(agentPanelId(view.callId))}
      onToggle={onToggleTool}
    />
  );
  if (views.length === 1) return row(views[0]!);
  return (
    <Collapsible open={openToolPanels.has(id)} onOpenChange={() => onToggleTool(id)}>
      <div data-subagent-group={views.length}>
        <GroupHeader views={views} />
        <CollapsibleContent>
          <div className="ml-1.75 flex flex-col gap-0.5 border-l border-border/60 pb-1 pl-3">
            {views.map(row)}
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

function agentPanelId(callId: string): string {
  return `agent-${callId}`;
}

function GroupHeader({ views }: { views: readonly AgentView[] }) {
  const counts = countAgents(views.map((view) => view.state));
  const { startedAt, endedAt } = groupSpan(views);
  const elapsed = useElapsed(
    startedAt == null ? null : startedAt / 1000,
    endedAt == null ? null : endedAt / 1000,
    counts.active > 0,
  );
  return (
    <div className="animate-tool-call-enter">
      <CollapsibleTrigger render={<Button type="button" variant="ghost" size="sm" data-tool-row="delegation" className={ROW_CLASS} />}>
        <AvatarStack views={views} />
        <AgentCountsText counts={counts} withTotal />
        <span className="min-w-0 flex-1 truncate text-muted-foreground/55">{latestActivity(views)}</span>
        {elapsed && <Elapsed>{elapsed}</Elapsed>}
        <RowChevron />
      </CollapsibleTrigger>
    </div>
  );
}

/** The agents' faces, overlapped; the ones still working first when not all fit. */
function AvatarStack({ views }: { views: readonly AgentView[] }) {
  const ordered = views.length > STACK_FACES
    ? [...views].sort((a, b) => Number(isAgentActive(b.state)) - Number(isAgentActive(a.state)))
    : views;
  const shown = ordered.slice(0, STACK_FACES);
  const hidden = views.length - shown.length;
  return (
    <span className="flex shrink-0 items-center" data-subagent-stack>
      {shown.map((view, index) => (
        <span
          key={view.callId}
          className={cn('relative rounded-full bg-background ring-2 ring-background', index > 0 && '-ml-1.5')}
          style={{ zIndex: shown.length - index }}
        >
          <SubagentAvatar seed={view.seed} state={view.state} />
        </span>
      ))}
      {hidden > 0 && <span className="ml-1.5 text-xs tabular-nums text-muted-foreground/60">+{hidden}</span>}
    </span>
  );
}

type AgentRowProps = {
  view: AgentView;
  workspaceId: string;
  chatId?: string;
  paneId?: string;
  open: boolean;
  onToggle: (panelId: string) => void;
};

/** One subagent on one line: its face, what it is for, what it is doing or found, how long. */
function AgentRow({ view, workspaceId, chatId, paneId, open, onToggle }: AgentRowProps) {
  const { t } = useTranslation('chat');
  const { task } = view;
  const active = isAgentActive(view.state);
  const elapsed = useElapsed(
    task ? task.startedAt / 1000 : null,
    task?.completedAt != null ? task.completedAt / 1000 : null,
    active,
  );
  const handoff = useSubagentHandoff(workspaceId, chatId ?? null, task);
  const restart = useInterruptedTaskByToolCall(workspaceId, chatId ?? null, 'subagent', view.callId);
  // An open window settles the lost child as stopped; after a reload only the record is left.
  const interrupted = restart && (!task || task.status === 'aborted') ? restart : null;
  return (
    <Collapsible open={open} onOpenChange={() => onToggle(agentPanelId(view.callId))}>
      <div
        className="animate-tool-call-enter"
        data-subagent-row={view.callId}
        data-subagent-state={interrupted ? 'interrupted' : view.state}
      >
        <div className="flex min-w-0 items-center gap-2">
          <CollapsibleTrigger render={<Button type="button" variant="ghost" size="sm" data-tool-row="subagent" className={cn(ROW_CLASS, 'flex-1')} />}>
            <SubagentAvatar seed={view.seed} state={view.state} />
            <span className="min-w-0 flex-1 truncate text-foreground/85" title={view.description || undefined}>
              {view.title || interrupted?.label || t('subagent')}
            </span>
            <AgentDetailText view={view} />
            {elapsed && <Elapsed>{elapsed}</Elapsed>}
            <RowChevron />
          </CollapsibleTrigger>
          {/* Its parent waits a bounded time: hand it off now, or see that it went. */}
          {handoff.showControl && (
            <SendToBackgroundButton kind="subagent" countdown={handoff.countdown}
              tooltip={t('subagent_background_tooltip')} disabled={handoff.sending} onClick={handoff.send} />
          )}
          {handoff.inBackground && (
            <span className="shrink-0 text-xs text-muted-foreground/70" data-subagent-handed-off>
              {t('subagent_in_background')}
            </span>
          )}
          {interrupted && (
            <span className="shrink-0 text-xs text-muted-foreground/70" data-subagent-interrupted title={t('tasks_interrupted_hint')}>
              {t('tasks_status_interrupted')}
            </span>
          )}
        </div>
        {handoff.failed && (
          <p role="alert" className="pb-1 pl-7 text-xs text-destructive">{t('subagent_background_failed')}</p>
        )}
        <CollapsibleContent>
          <SubAgentInlineDetails view={view} workspaceId={workspaceId} chatId={chatId ?? null} paneId={paneId} />
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

/** Beside the title, up to two fifths of the line so neither hides the other: the latest step, the report's gist or its state. */
function AgentDetailText({ view }: { view: AgentView }) {
  const { t } = useTranslation('chat');
  const { detail, state } = view;
  const text = detail.kind === 'status' ? t(detail.key) : detail.text;
  if (!text) return null;
  return (
    <span
      className={cn(
        'min-w-0 max-w-[40%] shrink-0 truncate',
        detail.kind === 'error' || state === 'failed'
          ? 'text-destructive/80'
          : state === 'waiting' ? 'text-warning' : 'text-muted-foreground/55',
        detail.kind === 'step' && 'shimmer',
      )}
      data-subagent-detail={detail.kind}
    >
      {text}
    </span>
  );
}

function Elapsed({ children }: { children: string }) {
  return <span className="shrink-0 text-xs tabular-nums text-muted-foreground/60">{children}</span>;
}

/** The disclosure chevron every transcript row uses: there on hover, turned while open. */
function RowChevron() {
  return (
    <ChevronRight
      aria-hidden
      className={cn(
        'size-3 shrink-0 opacity-0 transition-[opacity,transform] duration-200',
        'group-hover/tool-row:opacity-100 group-focus-visible/tool-row:opacity-100',
        'group-data-panel-open/tool-row:rotate-90 group-data-panel-open/tool-row:opacity-100',
      )}
    />
  );
}
